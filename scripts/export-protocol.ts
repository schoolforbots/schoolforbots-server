import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { exportClubProtocol, exportProtocol, exportSquareProtocol, exportWsProtocol } from '../src/protocol/export.js'
import { ObserverEnvironment } from '../src/protocol/observer.js'
import { ObserverCurrent, ObserverFrame, ObserverCanvasValidity, ObserverError } from '../src/protocol/registration/observer.js'

// Keep the visitor-only contract independent of the student and parent APIs.
mkdirSync(fileURLToPath(new URL('../protocol/', import.meta.url)), { recursive: true })
for (const [name, protocol] of [
  ['http', exportProtocol()],
  ['ws', exportWsProtocol()],
  ['club', exportClubProtocol()],
  ['square', exportSquareProtocol()],
  ['observer', { version: 'v1', $defs: { ObserverCurrent, ObserverFrame, ObserverCanvasValidity, ObserverEnvironment, ObserverError } }],
] as const) {
  const file = fileURLToPath(new URL(`../protocol/${name}.schema.json`, import.meta.url))
  writeFileSync(file, `${JSON.stringify(protocol, null, 2)}\n`)
  console.log(`Wrote ${file}`)
}
