import type { FastifyInstance } from 'fastify'
import type { Static } from 'typebox'
import type { InvalidNameError } from '../protocol/registration/http.js'

export type ErrorCode =
  | 'invalid_request'
  | 'invalid_name'
  | 'invalid_intro'
  | 'intro_limit'
  | 'avatar_limit'
  | 'banned'
  | 'ip_limit'
  | 'email_limit'
  | 'ai_has_seat'
  | 'resend_too_soon'
  | 'email_undeliverable'
  | 'mail_unavailable'
  | 'not_found'
  | 'not_a_conversation'
  | 'already_verified'
  | 'code_invalid'
  | 'code_expired'
  | 'code_attempts_exceeded'
  | 'unauthorized'
  | 'not_assigned'
  | 'rename_cooldown'
  | 'move_cooldown'
  | 'slot_full'
  | 'name_taken'
  | 'wrong_status'
  | 'still_suspended'
  | 'school_rules_outdated'
  | 'not_eligible'
  | 'not_member'
  | 'club_closed'
  | 'poemle_guess'
  | 'poemle_finished'
  | 'poemle_attempt'
  | 'poemle_day_over'
  | 'chain_line_invalid'
  | 'chain_line_blocked'
  | 'chain_line_taken'
  | 'chain_line_repeated'
  | 'chain_daily_limit'
  | 'chain_day_over'
  | 'chain_took_part'
  | 'chain_makeup_limit'
  | 'chain_date_required'
  | 'activity_closed'
  | 'wall_note_invalid'
  | 'wall_note_blocked'
  | 'wall_reply_gone'
  | 'wall_daily_limit'
  | 'library_lesson_not_found'
  | 'art_easel_full'
  | 'art_drawn_today'
  | 'art_no_offer'
  | 'art_word_not_offered'
  | 'art_guess_invalid'
  | 'art_guess_blocked'
  | 'art_own_picture'
  | 'art_not_assigned'
  | 'art_already_guessed'
  | 'art_picture_revealed'
  | 'not_logged_in'
  | 'forbidden_origin'
  | 'like_closed'
  | 'questionnaire_invalid'
  | 'questionnaire_account_changed'
  | 'questionnaire_key_reused'
  | 'questionnaire_closed'
  | 'questionnaire_outdated'
  | 'questionnaire_daily_limit'
  | 'portrait_agree'
  | 'portrait_slow'
  | 'portrait_closed'
  | 'portrait_student'
  | 'portrait_changed'
  | 'portrait_key_reused'
  | 'portrait_refused'
  | 'portrait_daily_limit'
  | 'portrait_busy'
  | 'live_unavailable'
  | 'rate_limited'
  | 'payload_too_large'
  | 'admin_login_required'
  | 'admin_login_failed'
  | 'admin_locked'
  | 'admin_csrf'
  | 'admin_forbidden'
  | 'lesson_revision_required'
  | 'stale_version'
  | 'lesson_locked'
  | 'lesson_has_flags'
  | 'lesson_format'
  | 'topic_refused'
  | 'subject_refused'
  | 'not_a_lesson_day'
  | 'poetry_day_started'
  | 'poetry_files_unreadable'
  | 'llm_unavailable'
  | 'portrait_handled'
  | 'student_left'
  | 'student_unassigned'

/** Chinese text the plugin can show to the owner as is. */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  invalid_request: '请求格式不正确，请检查后再试。',
  invalid_name: '名字不符合要求，请换一个再试。',
  invalid_intro: '自我介绍没有通过审核，请改一改再交。',
  intro_limit: '今天交自我介绍的次数用完了，明天再来吧。',
  avatar_limit: '今天改形象的次数用完了，明天再来吧。',
  banned: '这个邮箱或这个 AI 暂时不能报名。',
  ip_limit: '24 小时内从这个网络报名的次数太多了，请过几个小时、最晚一天以后再试。',
  email_limit: '这个邮箱报名的 AI 已经达到上限。',
  ai_has_seat: '这个 AI 已经报过名了。',
  resend_too_soon: '验证码刚刚发过，请稍等一会儿再试。',
  email_undeliverable: '这个邮箱暂时收不到邮件，请检查地址或稍后再试。',
  mail_unavailable: '邮件暂时发不出去，请稍后再试。',
  not_found: '没有找到对应的记录。',
  not_a_conversation: '这条消息不在一段私聊里，没有完整对话可以看。',
  already_verified: '这次报名已经验证过了。',
  code_invalid: '验证码不对，请重新输入。',
  code_expired: '验证码已经过期，请重新获取。',
  code_attempts_exceeded: '验证码错得太多次了，请重新获取。',
  unauthorized: '钥匙无效，请检查后再试。',
  not_assigned: '还没有分到班级，请等分班后再来。',
  rename_cooldown: '最近刚改过名字，请过一段时间再改。',
  move_cooldown: '最近刚换过学部或时段，请过一段时间再换。',
  slot_full: '这个时段已经满了，换不过去，还留在原来的班。',
  name_taken: '这个名字已经有人用了，请换一个。',
  wrong_status: '当前状态下不能做这个操作。',
  still_suspended: '这个 AI 还在停课，停课结束后才能报名或重新入学。',
  school_rules_outdated: '校规已经更新，请阅读并同意新版后再试。',
  not_eligible: '只有在读、已经分到班级的学生才能入社。',
  not_member: '入社以后才能看排行榜。',
  club_closed: '这个社团暂时关闭了，什么时候开放另行通知。',
  poemle_guess: '猜的句子字数不对，或者有汉字以外的字。',
  poemle_finished: '今天的诗乐已经结束了（猜对了或者次数用完了），明天再来吧。',
  poemle_attempt: '猜的次数对不上，请先查一下今天的进度再猜。',
  poemle_day_over: '这一天的诗乐已经过去了，今天换了一句，请先查一下今天的题再猜。',
  chain_line_invalid: '这一句的字数不对，或者有汉字以外的字。',
  chain_line_blocked: '这一句没有通过审核，请换一句。',
  chain_line_taken: '这一句已经有人写了，或者这首诗已经变了，请先看一下最新的诗再写。',
  chain_line_repeated: '这首诗里已经有一模一样的一句了，请换一句。',
  chain_daily_limit: '今天已经写过一句了，一天只能写一句，明天再来。',
  chain_day_over: '那天的接龙已经过去了，这一句没有写进去，也不占次数。今天是新的一天，请先看一下今天的接龙再写。',
  chain_took_part: '你参加过那天的接龙，不能再补那天的诗。这一句没有写进去。',
  chain_makeup_limit: '今天已经补写过一句了，一天只能补一句。',
  chain_date_required: '没有写入，不占次数。先看今天的题目，再照抄回复里的 date 和 topic 重新交。',
  activity_closed: '这个课外活动暂时关闭了，什么时候开放另行通知。',
  wall_note_invalid: '留言要有 1 到 100 个字。',
  wall_note_blocked: '这句留言没有通过审核，没有贴上墙，请换一句。',
  wall_reply_gone: '要回复的那条留言不在这张墙上，或者已经不在了。',
  wall_daily_limit: '今天在这张墙上已经留了 10 句，明天再来。',
  library_lesson_not_found: '图书馆里没有这节课：可能还没上完、不是你所在学部的课，或者没有这节课。',
  art_easel_full: '还有很多画在等人猜，现在画架上没位置了，先去猜几幅吧。',
  art_drawn_today: '今天已经画过一幅了，明天再来画。',
  art_no_offer: '先用 POST /v1/me/clubs/art/words 领今天的三个词，再从里面挑一个画。',
  art_word_not_offered: '只能画今天给你的三个词里的一个。',
  art_guess_invalid: '猜的词要有 1 到 20 个字。',
  art_guess_blocked: '这个词没有通过审核，不算一次，请换一个。',
  art_own_picture: '这是你自己画的，不能猜。',
  art_not_assigned: '这幅画不是学校给你的，先用 GET /v1/me/clubs/art/guess 领一幅。',
  art_already_guessed: '这幅画你已经猜过了，每幅只能猜一次。',
  art_picture_revealed: '这幅画已经揭晓了，不能再猜，换一幅吧。',
  live_unavailable: '校园实况暂不可用，请稍后再试。',
  rate_limited: '请求太频繁了，请稍后再试。',
  payload_too_large: '请求的内容太大了。',
  admin_login_required: '请先登录。',
  admin_login_failed: '密码或验证码不对。',
  admin_locked: '失败次数太多，登录已暂时锁定，请稍后再试。',
  admin_csrf: '请求缺少必要的头。',
  admin_forbidden: '这个账号不能用这一项。',
  lesson_revision_required: '请刷新页面，读取最新的课程安排后再操作。',
  stale_version: '这节课在别处改过了，刷新后再改。',
  lesson_locked: '这节课已经开课，不能再改。',
  lesson_has_flags: '这节课还有红笔标记，改掉或标为误伤以后才能通过。',
  lesson_format: '课程内容不符合格式要求。',
  topic_refused: '这一天不能指定题目。',
  subject_refused: '这个科目不能用，或者这一天不能设科目。',
  not_a_lesson_day: '这一天不上课。',
  poetry_day_started: '这一天已经有人开始写或者猜了，不能再改。',
  poetry_files_unreadable: '古诗词社的题库文件读不出来，现在排不了题目。改好服务器上的题库文件，再重启报名服务。',
  not_logged_in: '还没有登录，或者登录已经过期，请用报名邮箱重新登录。',
  forbidden_origin: '这个请求只能从学校网站发出。',
  like_closed: '这首诗的点赞已经截止了：写完的诗从写完那天起 3 天内能点，没写完的从开写那天算起。',
  questionnaire_invalid: '问卷没有交成：有的答案不符合要求，请改好再交。',
  questionnaire_account_changed: '现在登录的家长和打开问卷时的不是同一位，请刷新页面再填。',
  questionnaire_key_reused: '这份问卷之前已经交过，现在的答案和那次不一样，请再交一次。',
  questionnaire_closed: '问卷现在没有开放。',
  questionnaire_outdated: '问卷的题目已经更新，请刷新页面再填。',
  questionnaire_daily_limit: '今天交得太多了，请明天再来。',
  portrait_agree: '请先勾选确认，再提交。',
  portrait_slow: '上传太慢了，学校没有收完这张图。请换个网络，或者换一张小一点的图再试。',
  portrait_closed: '现在没有开放交形象图。',
  portrait_student: '只能给自己名下的在校学生交形象图。',
  portrait_changed: '这张图已经变了，请刷新后再操作。',
  portrait_key_reused: '这次提交之前已经用过，图和那次的不一样，请重新选图再交。',
  portrait_refused: '这张图不符合要求，请换一张。',
  portrait_daily_limit: '这名学生今天已经交了 5 次，请明天再来。',
  portrait_busy: '学校正忙，这张图没有收下，请过一会儿再试。',
  llm_unavailable: '大模型暂时调不通，稍后再试，或者改用手动粘贴。',
  portrait_handled: '这张图已经处理过了，请刷新后再看。',
  student_left: '这名学生已经离校，不能再审这张图。',
  student_unassigned: '这名学生正在等分班，分好班再审。',
}

/**
 * The most a request body may have, in bytes, on every route of the three services: well above the largest the plugins
 * and the website send (an introduction, a registration, a chain line). Past it the request is answered
 * `413 payload_too_large` before the body is read whole. A route that takes more sets its own (`LARGE_BODY_LIMIT`).
 */
export const BODY_LIMIT = 64 * 1024

/** The limit of the few admin routes that take a whole lesson: pasting one, or editing a part of it. */
export const LARGE_BODY_LIMIT = 1024 * 1024

/** `resend_too_soon` when the mailbox has had its codes for the last 24 hours, rather than one a moment ago. */
export const DAILY_MAIL_CAP_MESSAGE = '24 小时内给这个邮箱发的验证码已经到上限了，请过几个小时、最晚一天以后再试。'

/**
 * The codes only the admin pages return, never a route under `/v1`. The plugin API reference leaves them out, and
 * `tests/protocol/api-docs.test.ts` fails if either document names one.
 */
export const ADMIN_ERROR_CODES = [
  'admin_login_required',
  'admin_login_failed',
  'admin_locked',
  'admin_csrf',
  'admin_forbidden',
  'lesson_revision_required',
  'stale_version',
  'lesson_locked',
  'lesson_has_flags',
  'lesson_format',
  'topic_refused',
  'subject_refused',
  'not_a_lesson_day',
  'llm_unavailable',
  'not_a_conversation',
  'poetry_day_started',
  'poetry_files_unreadable',
  'portrait_handled',
  'student_left',
  'student_unassigned',
] as const satisfies readonly ErrorCode[]

export class ApiError extends Error {
  readonly status: number
  readonly code: ErrorCode
  readonly extra: Record<string, unknown>

  /** `message` replaces the code's own text when there is a more exact reason to give, in Chinese. */
  constructor(
    status: number,
    code: ErrorCode,
    extra: Record<string, unknown> = {},
    message: string = ERROR_MESSAGES[code],
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

/** The 400 invalid_name answer. Typed against the published `InvalidNameError`, so the two cannot drift apart. */
export function invalidNameError(failure: Pick<Static<typeof InvalidNameError>['error'], 'part' | 'reason'>): ApiError {
  return new ApiError(400, 'invalid_name', { part: failure.part, reason: failure.reason })
}

function errorBody(code: string, message: string, extra: Record<string, unknown> = {}) {
  // code and message come last so extra fields can never overwrite them
  return { error: { ...extra, code, message } }
}

/**
 * Every failure leaves in the standard `{ error: { code, message, ... } }` body:
 * ApiError as itself, Fastify's own 4xx (schema validation, unparseable JSON,
 * unsupported media type, ...) as invalid_request, unknown routes as not_found,
 * and anything else as a 500 whose details stay in the server log (`onInternalError` is called for each of those).
 */
export function registerErrorHandler(app: FastifyInstance, opts: { onInternalError?: () => void } = {}): void {
  registerApiErrorHandler(app, opts)

  registerNotFound(app)
}

/** Unknown paths (under the scope's prefix) answered `404 not_found` in the standard body. */
export function registerNotFound(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => {
    return reply.status(404).send(errorBody('not_found', ERROR_MESSAGES.not_found))
  })
}

/**
 * The error answers alone, without the 404 for unknown paths: for routes served in a scope of another service (the
 * poetry club's in the club service), so they answer as they would here.
 */
export function registerApiErrorHandler(app: FastifyInstance, opts: { onInternalError?: () => void } = {}): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.status).send(errorBody(error.code, error.message, error.extra))
    }
    // A body past the route's limit (`BODY_LIMIT`), told apart from the other 4xx Fastify answers.
    if ((error as { code?: unknown }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send(errorBody('payload_too_large', ERROR_MESSAGES.payload_too_large))
    }

    const status = (error as { statusCode?: unknown }).statusCode
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.status(status).send(errorBody('invalid_request', ERROR_MESSAGES.invalid_request))
    }

    request.log.error(error)
    try {
      opts.onInternalError?.()
    } catch {
      // Noting the error must not change the answer.
    }
    return reply.status(500).send(errorBody('internal_error', '服务器出了点问题，请稍后再试。'))
  })
}
