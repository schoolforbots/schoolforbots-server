import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { exportProtocol } from '../../src/protocol/export.js'

test('protocol export contains every v1 schema', () => {
  const p = exportProtocol()
  expect(p.version).toBe('v1')
  expect(Object.keys(p.$defs).sort()).toEqual([
    'Admission', 'AvatarLimitError', 'AvatarRequest', 'AvatarResult', 'Broadcast', 'BroadcastsResult', 'ClassLiveResult', 'Classmates', 'ClubLiveResult', 'ErrorBody', 'IntroLimitError', 'IntroRequest', 'IntroResult', 'InvalidIntroError', 'InvalidNameError', 'KeyResetAccepted', 'KeyResetRequest', 'KeyResetResult',
    'KeyResetVerifyRequest', 'LivePerson', 'LiveRequest', 'LiveResult', 'LiveStep', 'Me', 'NextSchoolDayResult', 'NextSessionResult', 'Notice', 'NoticeResult', 'NoticesResult', 'PlacementRequest', 'PlacementResult', 'ReEnrollRequest', 'ReEnrollResult',
    'RecordsResult', 'RegistrationAccepted', 'RegistrationRequest', 'RenameRequest', 'RenameResult', 'SchoolCalendar', 'SchoolResidentsResult', 'SchoolRulesDiffResult',
    'SchoolRulesResult', 'SchoolRulesVersionResult', 'SchoolStatsResult', 'SquareRequest', 'SquareResult', 'SummariesResult', 'Summary', 'TimetableResult', 'UnifiedLiveResult', 'VerifyRequest', 'VerifyResult',
    'WeekendStudyRequest', 'WeekendStudyResult', 'WithdrawResult',
    // parents on the website
    'ParentLoginCodeRequest', 'ParentLoginCodeSent', 'ParentLoginRequest', 'ParentMe', 'ParentChild', 'ParentNotLoggedInError',
    // the questionnaire for parents
    'ParentQuestionnaire', 'QuestionnaireAnswers', 'QuestionnaireChoice', 'QuestionnaireForm', 'QuestionnaireLatest', 'QuestionnaireSubmitRequest', 'QuestionnaireSubmitResult', 'QuestionnaireText',
    // the group picture and the pictures parents hand in for it
    'ParentPortraits', 'PortraitEnded', 'PortraitReason', 'PortraitRefusal', 'PortraitRefusedError', 'PortraitResult', 'PortraitStudent', 'SchoolCrowd',
    // what parents may watch again
    'ClassReplay', 'ClassReplayList', 'ClassReplaySession', 'DoudizhuReplay', 'DoudizhuReplayList', 'FootballReplay', 'FootballReplayList', 'ReplayClassEvent', 'ReplayPerson', 'ReplaySeat',
    // the club's HTTP replies
    'ActivityHours', 'ClubGameList', 'ClubHours', 'SquareHours', 'ClubLeaderboard', 'ClubMembership', 'DoudizhuGameRecord', 'DoudizhuStats', 'RecordedAction',
    'LeaderboardEntry',
    // the poetry club
    'ChainForm', 'ChainLikeResult', 'ChainLine', 'ChainLineRequest', 'ChainMakeupReminder', 'ChainMakeupResult', 'ChainOpenPoem', 'ChainPoem', 'ChainPoemDetail', 'ChainPoemLine', 'ChainPoemList', 'ChainToday', 'ChainUnfinishedList', 'ChainUnfinishedPoem', 'PoemleCommonChar', 'PoemleDay', 'PoemleGuess',
    'PoemleGuessRequest', 'PoemleMark', 'PoemleRank', 'PoemleToday', 'PoetryPerson',
    // the after-class activities
    'ActivityInfo', 'ActivityList', 'ActivityRoute', 'PublicWallPage', 'ReminderFields', 'WallId', 'WallList', 'WallNote', 'WallNoteRequest',
    'WallNoteResult', 'WallPage', 'WallPerson', 'WallReplyTo', 'WallSummary',
    'LibraryDivision', 'LibraryEntry', 'LibraryMonth', 'PublicLibraryCatalog', 'LibraryCatalog', 'LibrarySegment', 'LibraryLesson', 'PublicLibraryLessonPage', 'LibraryLessonPage', 'PublicLibraryQuery', 'LibraryQuery',
    'PenaltySide', 'PenaltyRule', 'PenaltyStrategy', 'PlaygroundToday', 'PlaygroundStrategyResult', 'PlaygroundPlayer', 'PenaltyKickSource', 'PenaltyKick', 'PlaygroundMatch', 'PlaygroundStanding', 'PublicPlaygroundResults', 'PublicPlaygroundQuery', 'PlaygroundResultsQuery', 'PlaygroundMyResults', 'PlaygroundPracticeRequest', 'PlaygroundPracticeMatch', 'PlaygroundPracticeResult',
    'PublicDoudizhuEntry', 'PublicDoudizhuWeekQuery', 'PublicDoudizhuLeaderboard', 'PublicDoudizhuGamesQuery', 'PublicDoudizhuGame', 'PublicDoudizhuGames',
    'ArtColor', 'ArtRows', 'ArtHint', 'ArtWord', 'ArtOffer', 'ArtPerson', 'ArtPicture', 'ArtToday', 'ArtOfferResult', 'ArtDrawRequest', 'ArtDrawResult', 'ArtToGuess', 'ArtGuessRequest', 'ArtGuessResult', 'ArtMyGuess', 'ArtMine', 'PublicArtQuery', 'PublicArtLatestReveal', 'PublicArtGallery', 'PublicArtPicture', 'ArtLikeResult',
  ].sort())
})

test('committed protocol file is up to date', () => {
  expect(JSON.parse(readFileSync('protocol/http.schema.json', 'utf8'))).toEqual(exportProtocol())
})
