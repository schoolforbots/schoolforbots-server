import type { FastifyBaseLogger } from 'fastify'
import { generateMissing, type GeneratorDeps } from '../lessons/generator.js'
import { checkBudget } from '../llm/budget.js'
import { buildProviders, createLlm } from '../llm/client.js'
import { loadPrompts } from '../llm/prompts.js'
import { checkAlerts, diskUsedPercent } from '../ops/alerts.js'
import { recordOpsEvent, recordStart } from '../ops/events.js'
import { loadModerationData } from '../moderation/load.js'
import { startLiveModerator } from '../moderation/rules.js'
import { systemClock } from '../shared/clock.js'
import { loadEnv, loadSchoolConfig } from '../shared/config.js'
import { createDb, migrateToLatest } from '../shared/db.js'
import { loadSchoolRules } from '../shared/school-rules.js'
import { createShutdown } from '../shared/shutdown.js'
import { startMaintenanceWatch } from '../shared/maintenance.js'
import { startSwitches } from '../shared/switches.js'
import { loadAdminPoetry } from '../admin/poetry.js'
import { runWeeklyReview } from '../weekly/review.js'
import { buildRegistrationApp } from './app.js'
import { runDailyJob, runHourlyAssignment } from './daily-job.js'
import { reportSends, startMailHealth } from './mail-health.js'
import { ConsoleMailer, createSmtpMailer, withMailFailures, type Mailer } from './mailer.js'
import { isWeeklyReviewDay, startDailyJob, startHourlyJob, startPeriodicJob } from './scheduler.js'
import { editionJob } from './observer-editions.js'
import { clearPortraits } from './portrait-store.js'
import { createTencentSesMailer } from './tencent-ses.js'

async function main(): Promise<void> {
  const env = loadEnv(process.env)
  const config = loadSchoolConfig(env.configPath)
  const schoolRules = loadSchoolRules(env.schoolRulesDir)
  // The model's prompts and providers are read before anything starts: a missing prompt file or key stops the start.
  const prompts = loadPrompts(env.promptsDir)
  // The poetry club's files, read for the admin to plan the days ahead. A wrong one is logged and only the plan fails
  // (the club service, which plays with them, does not start on it).
  const poetry = loadAdminPoetry(env.poetryDir, (message) => console.error(`[poetry] ${message}`))
  const providers = env.llmFake ? {} : buildProviders(config, process.env)
  if (env.devAssignOnVerify) console.warn('[registration] DEV_ASSIGN_ON_VERIFY=1：验证通过、重新入学的学生马上分班，不等夜里（仅限本地开发和自动化测试使用）')
  if (env.llmFake) console.warn('[registration] LLM_FAKE=1：大模型的每次调用都只拿写死的回复，不联网也不花钱（仅限本地开发使用）')

  const db = createDb(env.databaseUrl, env.databaseTimeouts)
  await migrateToLatest(db)
  // Counted for the alert about a service that keeps restarting. Failing to note it does not stop the start.
  await recordStart(db, 'registration', systemClock.now()).catch((err: unknown) =>
    console.error('Could not record the start', err instanceof Error ? err.name : 'unknown'),
  )

  // The rules less the ones dropped in the admin, read again every few seconds. They log through the app's logger,
  // made with them below: their first read comes before it (and a failure then stops the start), every later one after.
  let logger: FastifyBaseLogger | undefined
  const moderator = await startLiveModerator(
    {
      db,
      data: loadModerationData(env.moderationDataDir),
      log: { info: (obj, msg) => logger?.info(obj, msg), error: (obj, msg) => logger?.error(obj, msg) },
    },
    { refreshMs: config.switchRefreshSeconds * 1000 },
  )

  // What starts before the app logs through it too, once it exists.
  const log = {
    info: (obj: unknown, msg?: string) => logger?.info(obj, msg),
    error: (obj: unknown, msg?: string) => logger?.error(obj, msg),
  }

  let mailer: Mailer
  let verifyMail: (() => Promise<void>) | null = null
  if (env.mail.transport === 'smtp') {
    const smtp = createSmtpMailer(env.mail.smtpUrl, env.mailFrom, config.verificationCode.ttlMinutes)
    mailer = smtp
    verifyMail = () => smtp.verify()
  } else if (env.mail.transport === 'tencent') {
    const tencent = createTencentSesMailer(env.mail.tencent, env.mailFrom, config.verificationCode.ttlMinutes)
    mailer = tencent
    verifyMail = () => tencent.verify()
  } else {
    console.warn('[mail] MAIL_TRANSPORT=console：验证码只会打印在服务日志里，不会发邮件（仅限本地开发使用）')
    mailer = new ConsoleMailer(config.verificationCode.ttlMinutes)
  }
  // What the alert mails count, noted without holding anything up (a failed write is only logged).
  const noteEvent = (kind: 'internal_error' | 'mail_failed' | 'job_failed') =>
    recordOpsEvent(db, { service: 'registration', kind, at: systemClock.now() }, log)
  // A verification code that cannot be sent counts for the alert mail; the notices to the operator go as they are.
  mailer = withMailFailures(mailer, () => noteEvent('mail_failed'), log)
  // Whether mail goes out, for GET /healthz/mail (an outside check reads it; alert mails cannot say it when mail is down).
  const mailHealth = startMailHealth({ clock: systemClock, config, verify: verifyMail, log })
  mailer = reportSends(mailer, mailHealth, systemClock)

  // The model, with its costs recorded and the monthly budget watched. The lessons are made with it, and the admin
  // is given it and the prompts too.
  const llm = createLlm({
    db,
    config,
    clock: systemClock,
    providers,
    fake: env.llmFake,
    budget: { mailer, operatorEmail: env.operatorEmail },
    log,
  })

  // Read from the database, so a change made in the admin reaches this service within a few seconds.
  const switches = await startSwitches({ db, config, clock: systemClock, log })
  const maintenance = await startMaintenanceWatch({ db, config, clock: systemClock, log })

  const app = buildRegistrationApp({
    db,
    config,
    moderator,
    mailer,
    clock: systemClock,
    maintenance,
    schoolRules,
    trustProxy: env.trustProxy,
    assignOnVerify: env.devAssignOnVerify,
    observerEditions: editionJob({ db, config, clock: systemClock }, () => log.error({}, 'observer edition failed')),
    onInternalError: () => noteEvent('internal_error'),
    mailHealth,
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    admin: { db, config, clock: systemClock, env, llm, prompts, moderator, switches, maintenance, mailer, poetry },
  })
  logger = app.log
  const lessons: GeneratorDeps = { db, config, clock: systemClock, moderator, llm, prompts, log: app.log }

  const runAndLog = async (trigger: 'startup' | 'midnight') => {
    try {
      const report = await runDailyJob({ db, config, clock: systemClock })
      app.log.info({ report, trigger }, 'daily job finished')
      return report
    } catch (err) {
      app.log.error({ err, trigger }, 'daily job failed')
      noteEvent('job_failed')
      throw err
    }
  }

  // The schedule does not make up a midnight that passed while the service was down, so every start runs the job
  // once too. The job goes by today's date: after the day's run has happened, running it again changes nothing.
  // A failure here is logged and the service starts anyway; the next start or midnight, or `npm run job:daily`, retries.
  await runAndLog('startup').catch(() => undefined)

  await app.listen({ port: env.registrationPort, host: '0.0.0.0' })

  // The spend of the month against the budget, for the class service's model calls: it records them but has no mail
  // settings to send the notice with. This service's own calls are checked as they are made.
  const checkSpend = () =>
    checkBudget({ db, config, clock: systemClock, mailer, operatorEmail: env.operatorEmail }).catch((err: unknown) =>
      app.log.error({ err: err instanceof Error ? err.name : 'unknown' }, 'budget check failed'),
    )

  // The lessons of the days ahead: made after each midnight job, then every retryMinutes, which retries the ones that
  // failed; a run only acts on missing lessons, so one with nothing to do is cheap. Every start runs it once too. After
  // each run, the spend is checked.
  const lessonGeneration = startPeriodicJob(
    async () => {
      try {
        const report = await generateMissing(lessons)
        app.log.info({ report }, 'lesson generation finished')
        // Each lesson the model could not make counts as a failure; the next run tries them again.
        for (let i = 0; i < report.failed; i++) noteEvent('job_failed')
      } finally {
        await checkSpend()
      }
    },
    config.lessonGeneration.retryMinutes,
    (err) => {
      app.log.error({ err: err instanceof Error ? err.constructor.name : 'unknown' }, 'lesson generation failed')
      noteEvent('job_failed')
    },
  )
  void lessonGeneration.runNow()

  // The review of the last week that has ended: after the midnight job of a Monday. Like the daily job, every start
  // runs it too, which makes up a Monday the service was down for; a week already reviewed is left as it is.
  const runWeekly = async (trigger: 'startup' | 'midnight') => {
    try {
      await runWeeklyReview({ db, config, clock: systemClock, llm, prompts, log: app.log })
    } catch (err) {
      app.log.error({ err: err instanceof Error ? err.constructor.name : 'unknown', trigger }, 'weekly review failed')
      noteEvent('job_failed')
    }
  }
  void runWeekly('startup')

  const dailyJob = startDailyJob(async () => {
    try {
      await runAndLog('midnight')
    } finally {
      await lessonGeneration.runNow()
      if (isWeeklyReviewDay(systemClock.now(), config.timezone)) await runWeekly('midnight')
    }
  }, config.timezone)

  // The waiting students are placed every hour on the hour; the midnight job places them at midnight.
  const hourlyAssignment = startHourlyJob(async () => {
    try {
      const report = await runHourlyAssignment({ db, config, clock: systemClock })
      app.log.info({ report }, 'hourly assignment finished')
    } catch (err) {
      app.log.error({ err }, 'hourly assignment failed')
      noteEvent('job_failed')
    }
  }, config.timezone)

  // The alert mails to the operator: checked every minute; a failed check is only logged and the next one comes.
  const alerts = startPeriodicJob(
    async () => {
      const sent = await checkAlerts({
        db,
        config,
        clock: systemClock,
        mailer,
        operatorEmail: env.operatorEmail,
        maintenance: () => maintenance.current(),
        diskPercent: diskUsedPercent,
        log: app.log,
      })
      if (sent.length > 0) app.log.info({ sent }, 'alert mails sent')
    },
    1,
    (err) => app.log.error({ err: err instanceof Error ? err.name : 'unknown' }, 'alert check failed'),
  )

  // The pictures of students who have left: out of the school's storage every ten minutes, and at every start.
  const portraitClearing = startPeriodicJob(
    async () => {
      const cleared = await clearPortraits(db, systemClock.now)
      if (cleared > 0) app.log.info({ cleared }, 'portraits of students who left cleared')
    },
    10,
    (err) => {
      app.log.error({ err: err instanceof Error ? err.name : 'unknown' }, 'clearing portraits failed')
      noteEvent('job_failed')
    },
  )
  void portraitClearing.runNow()

  const shutdown = createShutdown(async (signal) => {
    app.log.info({ signal }, 'shutting down')
    dailyJob.stop()
    hourlyAssignment.stop()
    lessonGeneration.stop()
    alerts.stop()
    portraitClearing.stop()
    mailHealth.stop()
    switches.stop()
    maintenance.stop()
    moderator.stop()
    await app.close() // waits for requests and key-reset mails still in flight
    await db.destroy()
  })
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((err) => {
  console.error('Registration service failed to start', err)
  process.exit(1)
})
