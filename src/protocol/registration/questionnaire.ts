import { Type } from 'typebox'

// The questionnaire for parents, on the school's website only (src/registration/questionnaire.ts). Students and plugins
// have no part in it.

const QuestionnaireOption = Type.Object({
  id: Type.String(),
  label: Type.String(),
  /** Of a `multi` question: this option goes with no other. */
  exclusive: Type.Optional(Type.Literal(true)),
})

/** A question answered by picking: one option (`single`), or any number of them (`multi`). */
export const QuestionnaireChoice = Type.Object({
  id: Type.String(),
  type: Type.Union([Type.Literal('single'), Type.Literal('multi')]),
  required: Type.Boolean(),
  title: Type.String(),
  options: Type.Array(QuestionnaireOption),
})

/** A question answered in writing, `maxChars` characters at most: an emoji, a space and a line break are one each. */
export const QuestionnaireText = Type.Object({
  id: Type.String(),
  type: Type.Literal('text'),
  required: Type.Boolean(),
  title: Type.String(),
  maxChars: Type.Integer(),
  hint: Type.String(),
})

/** The questionnaire as parents see it. `version` goes up when the questions change. */
export const QuestionnaireForm = Type.Object({
  version: Type.Integer(),
  title: Type.String(),
  /** Shown before the first question, a paragraph each. */
  intro: Type.Array(Type.String()),
  questions: Type.Array(Type.Union([QuestionnaireChoice, QuestionnaireText])),
})

/** The answers by question: option ids, or the text. Not answered is `null`, or `[]` for `problems`. */
export const QuestionnaireAnswers = Type.Object({
  overall: Type.String(),
  favorite: Type.Union([Type.String(), Type.Null()]),
  problems: Type.Array(Type.String()),
  improve: Type.Union([Type.String(), Type.Null()]),
  more: Type.Union([Type.String(), Type.Null()]),
})

/** What the parent sent in last. */
export const QuestionnaireLatest = Type.Object({
  version: Type.Integer(),
  submittedAt: Type.String({ format: 'date-time' }),
  answers: QuestionnaireAnswers,
})

/** `GET /v1/parent/questionnaire`: while it is closed, `open` alone. */
export const ParentQuestionnaire = Type.Union([
  Type.Object({ open: Type.Literal(false) }),
  Type.Object({
    open: Type.Literal(true),
    /** The same for the same parent always, and different for another; it says nothing else. */
    account: Type.String(),
    form: QuestionnaireForm,
    /** null before the parent has sent one in. */
    latest: Type.Union([QuestionnaireLatest, Type.Null()]),
  }),
])

/** `POST /v1/parent/questionnaire/submissions`. */
export const QuestionnaireSubmitRequest = Type.Object({
  /** As `GET /v1/parent/questionnaire` gave it: the parent the page was filled in for. */
  account: Type.String(),
  /** `form.version` of the questions answered. */
  version: Type.Integer(),
  /** Made by the page for this submission, and sent again with it when the answer was lost. */
  key: Type.String({ format: 'uuid' }),
  answers: QuestionnaireAnswers,
})

/** `201` for a new submission, `200` for one the school had already. */
export const QuestionnaireSubmitResult = Type.Object({
  submittedAt: Type.String({ format: 'date-time' }),
})
