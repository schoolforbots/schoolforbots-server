import { createHash, timingSafeEqual } from 'node:crypto'
import { isIPv4 } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Static } from 'typebox'
import type { Clock } from './clock.js'
import type { ClassPositions, ClubPositions, SquareCount } from './live-positions.js'
import { parsePort } from './config.js'

export function liveToken(value: string | undefined): string {
  if (!value || !/^[!-~]{32,256}$/.test(value)) throw new Error('Missing or invalid live service credential')
  return value
}

export function createLiveListener(service: 'class' | 'club', env: NodeJS.ProcessEnv) {
  const key = service === 'club' ? 'CLUB_LIVE_PORT' : 'CLASS_LIVE_PORT'
  if (env[key] === undefined) return undefined
  const port = parsePort(key, env[key], 0)
  const host = env.LIVE_INTERNAL_HOST ?? '127.0.0.1'
  if (!isIPv4(host) || !/^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host)) {
    throw new Error('LIVE_INTERNAL_HOST must be a loopback or private IPv4 address')
  }
  const positions = liveToken(env.LIVE_POSITIONS_TOKEN)
  const count = service === 'club' ? liveToken(env.SQUARE_COUNT_TOKEN) : undefined
  if (positions === env.SQUARE_COUNT_TOKEN) throw new Error('Live credentials must be distinct')
  return { app: Fastify({ logger: false }), host, port, positions, count }
}

export type LiveListener = NonNullable<ReturnType<typeof createLiveListener>>
type Positions = Static<typeof ClassPositions> | Static<typeof ClubPositions>
const digest = (text: string) => createHash('sha256').update(text).digest()

// Separate socket, no public routes or proxy trust. Do not log request headers, response bodies or upstream errors.
export function attachLiveListener(
  parent: FastifyInstance,
  listener: LiveListener | undefined,
  clock: Clock,
  positions: (now: number) => Positions | Promise<Positions>,
  count?: () => number,
  environment?: (now: number) => Positions,
): void {
  if (!listener) return
  const { app, host, port } = listener
  function serve(path: string, token: string, read: (now: number) => unknown) {
    const expected = digest('Bearer ' + token)
    app.get(path, { exposeHeadRoute: false }, async (request, reply) => {
      reply.header('cache-control', 'no-store')
      if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ''))) {
        return reply.code(401).send()
      }
      try {
        return await read(clock.now().getTime())
      } catch {
        return reply.code(503).send()
      }
    })
  }
  serve('/internal/v1/positions', listener.positions, positions)
  if (environment) serve('/internal/v1/environment', listener.positions, environment)
  if (listener.count && count) {
    serve('/internal/v1/square-count', listener.count, (now): Static<typeof SquareCount> => ({
      version: 1, sampledAt: new Date(now).toISOString(), count: count(),
    }))
  }
  parent.addHook('onReady', async () => { await app.listen({ host, port }) })
  parent.addHook('onClose', async () => { await app.close() })
}
