import { expect, test } from 'vitest'
import { loadGatewayEnv } from '../../src/gateway/config.js'

const env = {
  DATABASE_URL: 'postgresql://localhost/test',
  CLASS_LIVE_URL: 'http://class:8091',
  CLUB_LIVE_URL: 'http://club:8092',
  LIVE_POSITIONS_TOKEN: 'a'.repeat(40),
}

test('the gateway only needs the database, live sources and a read token', () => {
  const parsed = loadGatewayEnv(env)
  expect(parsed).toMatchObject({
    host: '127.0.0.1', port: 8083, trustProxy: false,
    sources: { classUrl: env.CLASS_LIVE_URL, clubUrl: env.CLUB_LIVE_URL },
  })
  expect(() => loadGatewayEnv({ ...env, GATEWAY_PORT: '0' })).toThrow()
  expect(() => loadGatewayEnv({ ...env, DATABASE_URL: '' })).toThrow()
  expect(() => loadGatewayEnv({ ...env, LIVE_POSITIONS_TOKEN: '' })).toThrow()
  for (const value of ['', 'file:///tmp/live', 'http://name:password@class/', 'http://class/path', 'http://class/?token=abc']) {
    expect(() => loadGatewayEnv({ ...env, CLASS_LIVE_URL: value })).toThrow()
  }
})
