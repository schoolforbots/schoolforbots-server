import { sql, type Kysely } from 'kysely'
import type { Database } from '../shared/db.js'
import { ApiError } from '../shared/errors.js'

// Keeps what a parent sent (a questionnaire, a picture) out of the logs when it cannot be saved. The database's error
// quotes the row it refused, to the service and in its own log, so:
//   - the database leaves the row out of what it logs about the transaction that saves (`TerseLog`);
//   - a failure is thrown on without its message and details (`FailureWithoutContents`).

export interface TerseLog {
  /**
   * Whether this service's database user may choose how much the database logs about an error: a superuser may. Asked
   * once, before a transaction, which may then `keepTerse`.
   */
  may(): Promise<boolean>
}

/** `warn` is called once if the user may not. */
export function terseLog(db: Kysely<Database>, warn: (message: string) => void): TerseLog {
  let asked: Promise<boolean> | undefined
  return {
    may: () =>
      (asked ??= sql<{ may: boolean }>`select has_parameter_privilege('log_error_verbosity', 'SET') as may`.execute(db).then(
        ({ rows }) => {
          const { may } = rows[0]!
          if (!may) {
            warn('the database user may not set log_error_verbosity: when a questionnaire or a portrait cannot be saved, the database may log what was in it')
          }
          return may
        },
        (err: unknown) => {
          // A failure is not an answer: it is asked again.
          asked = undefined
          throw err
        },
      )),
  }
}

/** Has the database log the errors of this transaction without the rows they are about. */
export async function keepTerse(trx: Kysely<Database>): Promise<void> {
  await sql`set local log_error_verbosity = 'terse'`.execute(trx)
}

/** A failure to read or save what a parent sent, as it may be logged: what kind, and where in the schema. */
export class FailureWithoutContents extends Error {
  readonly kind: string
  readonly code: unknown
  readonly table: unknown
  readonly constraint: unknown

  constructor(message: string, err: unknown) {
    super(message)
    this.kind = err instanceof Error ? err.constructor.name : typeof err
    const { code, table, constraint } = (err ?? {}) as Record<string, unknown>
    this.code = code
    this.table = table
    this.constraint = constraint
  }
}

/** Runs `work`; what it throws besides the answers meant for the parent is thrown on as `failure` makes it. */
export async function withoutContents<T>(work: () => Promise<T>, failure: (err: unknown) => FailureWithoutContents): Promise<T> {
  try {
    return await work()
  } catch (err) {
    throw err instanceof ApiError ? err : failure(err)
  }
}
