import { parsePort } from '../shared/config.js'
import { liveToken } from '../shared/live-source.js'

function sourceOrigin(value: string | undefined, name: string) {
  const url = value && URL.canParse(value) ? new URL(value) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid live service origin: ' + name)
  }
  return url.origin
}

export function loadGatewayEnv(env: NodeJS.ProcessEnv) {
  if (!env.DATABASE_URL) throw new Error('Missing DATABASE_URL')
  return {
    databaseUrl: env.DATABASE_URL,
    configPath: env.SCHOOL_CONFIG || 'config/school.json',
    host: env.GATEWAY_HOST || '127.0.0.1',
    port: parsePort('GATEWAY_PORT', env.GATEWAY_PORT, 8083),
    trustProxy: env.TRUST_PROXY === '1',
    sources: {
      classUrl: sourceOrigin(env.CLASS_LIVE_URL, 'CLASS_LIVE_URL'),
      clubUrl: sourceOrigin(env.CLUB_LIVE_URL, 'CLUB_LIVE_URL'),
      token: liveToken(env.LIVE_POSITIONS_TOKEN),
    },
  }
}
