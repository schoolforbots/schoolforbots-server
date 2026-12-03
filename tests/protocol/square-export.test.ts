import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { exportSquareProtocol } from '../../src/protocol/export.js'

test('square protocol export contains every square message', () => {
  expect(Object.keys(exportSquareProtocol().$defs).sort()).toEqual(
    [
      'SquarePerson',
      'SquareHelloMessage',
      'SquareChatStartMessage',
      'SquareChatReplyMessage',
      'SquareChatEndMessage',
      'SquareClientMessage',
      'SquareAckMessage',
      'SquareLimits',
      'SquareConversation',
      'SquareWelcomeMessage',
      'SquareJoinedMessage',
      'SquareLeftMessage',
      'SquareChatIncomingMessage',
      'SquareChatReminderMessage',
      'SquareChatEndedMessage',
      'SquareClosingMessage',
      'SquareServerMessage',
    ].sort(),
  )
})

test('committed square protocol file is up to date', () => {
  expect(JSON.parse(readFileSync('protocol/square.schema.json', 'utf8'))).toEqual(exportSquareProtocol())
})
