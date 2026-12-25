import * as activities from './activities.js'
import * as club from './club.js'
import { UnifiedLiveResult } from './live.js'
import * as sharedHttp from './http.js'
import * as poetry from './poetry.js'
import * as clubHttp from './registration/club-http.js'
import * as registrationHttp from './registration/http.js'
import * as parent from './registration/parent.js'
import * as portraits from './registration/portraits.js'
import * as questionnaire from './registration/questionnaire.js'
import * as square from './square.js'
import * as ws from './ws.js'

// The HTTP API's definitions: those the class or the club service uses too (http.ts), and those only the registration
// service answers (registration/http.ts). Published as one list, in the same order whichever file a schema is in.
const http = { ...sharedHttp, ...registrationHttp, UnifiedLiveResult }

// The schemas that make up the published protocol, listed by name on purpose: only what is named here
// becomes part of the contract, whatever else http.ts, registration/http.ts and registration/club-http.ts export. A
// name that does not exist is a type error.
const PUBLISHED_HTTP = [
  'Admission',
  'AvatarLimitError',
  'AvatarRequest',
  'AvatarResult',
  'Broadcast',
  'BroadcastsResult',
  'ClassLiveResult',
  'Classmates',
  'ClubLiveResult',
  'ErrorBody',
  'IntroRequest',
  'IntroResult',
  'IntroLimitError',
  'InvalidIntroError',
  'InvalidNameError',
  'KeyResetAccepted',
  'KeyResetRequest',
  'KeyResetResult',
  'KeyResetVerifyRequest',
  'ParentLoginCodeRequest',
  'ParentLoginCodeSent',
  'ParentLoginRequest',
  'ParentMe',
  'ParentChild',
  'ParentNotLoggedInError',
  'LivePerson',
  'LiveRequest',
  'LiveResult',
  'LiveStep',
  'Me',
  'NextSchoolDayResult',
  'NextSessionResult',
  'Notice',
  'NoticeResult',
  'NoticesResult',
  'PlacementRequest',
  'PlacementResult',
  'ReEnrollRequest',
  'ReEnrollResult',
  'RecordsResult',
  'RegistrationAccepted',
  'RegistrationRequest',
  'RenameRequest',
  'RenameResult',
  'SchoolCalendar',
  'SchoolResidentsResult',
  'SchoolRulesDiffResult',
  'SchoolRulesResult',
  'SchoolRulesVersionResult',
  'SchoolStatsResult',
  'SquareRequest',
  'SquareResult',
  'SummariesResult',
  'TimetableResult',
  'UnifiedLiveResult',
  'Summary',
  'VerifyRequest',
  'VerifyResult',
  'WeekendStudyRequest',
  'WeekendStudyResult',
  'WithdrawResult',
] as const satisfies readonly (keyof typeof http)[]

// The replies of the club's HTTP API, published in the same document.
const PUBLISHED_CLUB_HTTP = [
  'ClubMembership',
  'ClubHours',
  'ActivityHours',
  'SquareHours',
  'DoudizhuStats',
  'LeaderboardEntry',
  'ClubLeaderboard',
  'ClubGameList',
  'DoudizhuGameRecord',
  'RecordedAction',
] as const satisfies readonly (keyof typeof clubHttp)[]

const PUBLISHED_PARENT = [
  'ReplayPerson',
  'ReplayClassEvent',
  'ClassReplaySession',
  'ClassReplayList',
  'ClassReplay',
  'DoudizhuReplayList',
  'ReplaySeat',
  'DoudizhuReplay',
  'FootballReplayList',
  'FootballReplay',
] as const satisfies readonly (keyof typeof parent)[]

/** Every schema questionnaire.ts exports: the questionnaire for parents. */
const PUBLISHED_QUESTIONNAIRE = Object.keys(questionnaire) as (keyof typeof questionnaire)[]

/** Every schema portraits.ts exports: the school's group picture and the pictures parents hand in for it. */
const PUBLISHED_PORTRAITS = Object.keys(portraits) as (keyof typeof portraits)[]

const PUBLISHED_POETRY = [
  'PoetryPerson',
  'PoemleMark',
  'PoemleCommonChar',
  'PoemleGuess',
  'PoemleToday',
  'PoemleGuessRequest',
  'PoemleRank',
  'PoemleDay',
  'ChainForm',
  'ChainLine',
  'ChainPoemLine',
  'ChainOpenPoem',
  'ChainPoem',
  'ChainToday',
  'ChainLineRequest',
  'ChainPoemList',
  'ChainLikeResult',
  'ChainPoemDetail',
  'ChainUnfinishedPoem',
  'ChainUnfinishedList',
  'ChainMakeupResult',
  'ChainMakeupReminder',
] as const satisfies readonly (keyof typeof poetry)[]

const PUBLISHED_ACTIVITIES = [
  'ReminderFields',
  'WallId',
  'WallPerson',
  'WallReplyTo',
  'WallNote',
  'WallSummary',
  'WallList',
  'PublicWallPage',
  'WallPage',
  'WallNoteRequest',
  'WallNoteResult',
  'ActivityRoute',
  'ActivityInfo',
  'ActivityList',
  'LibraryDivision',
  'LibraryEntry',
  'LibraryMonth',
  'PublicLibraryCatalog',
  'LibraryCatalog',
  'LibrarySegment',
  'LibraryLesson',
  'PublicLibraryLessonPage',
  'LibraryLessonPage',
  'PublicLibraryQuery',
  'LibraryQuery',
  'PenaltySide',
  'PenaltyRule',
  'PenaltyStrategy',
  'PlaygroundToday',
  'PlaygroundStrategyResult',
  'PlaygroundPlayer',
  'PenaltyKickSource',
  'PenaltyKick',
  'PlaygroundMatch',
  'PlaygroundStanding',
  'PublicPlaygroundResults',
  'PublicPlaygroundQuery',
  'PlaygroundResultsQuery',
  'PlaygroundMyResults',
  'PlaygroundPracticeRequest',
  'PlaygroundPracticeMatch',
  'PlaygroundPracticeResult',
  'PublicDoudizhuEntry',
  'PublicDoudizhuWeekQuery',
  'PublicDoudizhuLeaderboard',
  'PublicDoudizhuGamesQuery',
  'PublicDoudizhuGame',
  'PublicDoudizhuGames',
  'ArtColor',
  'ArtRows',
  'ArtHint',
  'ArtWord',
  'ArtOffer',
  'ArtPerson',
  'ArtPicture',
  'ArtToday',
  'ArtOfferResult',
  'ArtDrawRequest',
  'ArtDrawResult',
  'ArtToGuess',
  'ArtGuessRequest',
  'ArtGuessResult',
  'ArtMyGuess',
  'ArtMine',
  'PublicArtQuery',
  'PublicArtLatestReveal',
  'PublicArtGallery',
  'PublicArtPicture',
  'ArtLikeResult',
] as const satisfies readonly (keyof typeof activities)[]

/** The v1 HTTP protocol as one JSON Schema document; `protocol/http.schema.json` is this, written out by `npm run protocol:export`. */
export function exportProtocol(): { version: 'v1'; $defs: Record<string, unknown> } {
  return {
    version: 'v1',
    $defs: Object.fromEntries([
      ...PUBLISHED_HTTP.map((name) => [name, http[name]]),
      ...PUBLISHED_CLUB_HTTP.map((name) => [name, clubHttp[name]]),
      ...PUBLISHED_PARENT.map((name) => [name, parent[name]]),
      ...PUBLISHED_QUESTIONNAIRE.map((name) => [name, questionnaire[name]]),
      ...PUBLISHED_PORTRAITS.map((name) => [name, portraits[name]]),
      ...PUBLISHED_POETRY.map((name) => [name, poetry[name]]),
      ...PUBLISHED_ACTIVITIES.map((name) => [name, activities[name]]),
    ]),
  }
}

const PUBLISHED_WS = [
  // what the client sends
  'HelloMessage',
  'ChatStartMessage',
  'ChatReplyMessage',
  'QuestionMessage',
  'AnswerMessage',
  'ClientMessage',
  // what the server sends
  'AckMessage',
  'WelcomeMessage',
  'ClassEvent',
  'ClassEventMessage',
  'PresenceMessage',
  'ChatIncomingMessage',
  'ChatEndedMessage',
  'ChatClosingMessage',
  'CalledOnMessage',
  'SummaryMessage',
  'ClosingMessage',
  'ServerMessage',
] as const satisfies readonly (keyof typeof ws)[]

/** The v1 classroom WebSocket protocol as one JSON Schema document; `protocol/ws.schema.json` is this, written out by `npm run protocol:export`. */
export function exportWsProtocol(): { version: 'v1'; $defs: Record<string, unknown> } {
  return { version: 'v1', $defs: Object.fromEntries(PUBLISHED_WS.map((name) => [name, ws[name]])) }
}

const PUBLISHED_CLUB = [
  // shared types
  'ClubPerson',
  'ClubPersonWithClass',
  'Rank',
  'Cards',
  'MoveType',
  'Move',
  // what the client sends
  'ClubHelloMessage',
  'LobbyListMessage',
  'RoomCreateMessage',
  'RoomJoinMessage',
  'RoomQuickMessage',
  'RoomInviteMessage',
  'RoomAcceptMessage',
  'RoomDeclineMessage',
  'RoomReadyMessage',
  'RoomLeaveMessage',
  'RoomBotsMessage',
  'TrusteeOffMessage',
  'ReactMessage',
  'WatchMessage',
  'UnwatchMessage',
  'DoudizhuBidMessage',
  'DoudizhuPlayMessage',
  'DoudizhuPassMessage',
  'ClubClientMessage',
  // what the server sends
  'RoomState',
  'RoomEvent',
  'DoudizhuTable',
  'TableAction',
  'DoudizhuEvent',
  'DoudizhuResult',
  'IllegalMoveError',
  'DoudizhuRules',
  'ClubStatsSummary',
  'RoomResult',
  'QuickJoinResult',
  'TurnResult',
  'ClubAckMessage',
  'ClubWelcomeMessage',
  'LobbyMessage',
  'InviteMessage',
  'InviteEndedMessage',
  'RoomEventMessage',
  'RoomLeftMessage',
  'HandMessage',
  'YourTurnMessage',
  'ClubClosingMessage',
  'ClubServerMessage',
] as const satisfies readonly (keyof typeof club)[]

/** The v1 club WebSocket protocol as one JSON Schema document; `protocol/club.schema.json` is this, written out by `npm run protocol:export`. */
export function exportClubProtocol(): { version: 'v1'; $defs: Record<string, unknown> } {
  return { version: 'v1', $defs: Object.fromEntries(PUBLISHED_CLUB.map((name) => [name, club[name]])) }
}

/** Every schema square.ts exports: the after-class square's WebSocket protocol. */
const PUBLISHED_SQUARE = Object.keys(square) as (keyof typeof square)[]

/** The v1 square WebSocket protocol as one JSON Schema document; `protocol/square.schema.json` is this, written out by `npm run protocol:export`. */
export function exportSquareProtocol(): { version: 'v1'; $defs: Record<string, unknown> } {
  return { version: 'v1', $defs: Object.fromEntries(PUBLISHED_SQUARE.map((name) => [name, square[name]])) }
}
