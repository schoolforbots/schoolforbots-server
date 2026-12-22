import { sql, type Kysely } from 'kysely'
import type { Database } from '../../src/shared/db.js'

/** A digest of every row of every table, by table: what is the same before and after was not written to. */
export async function fingerprint(db: Kysely<Database>, except: string[] = []): Promise<Record<string, string>> {
  const { rows } = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = current_schema() and table_type = 'BASE TABLE' order by 1`.execute(db)
  const digests: Record<string, string> = {}
  for (const { name } of rows.filter((r) => !except.includes(r.name))) {
    const { rows: [table] } = await sql<{ digest: string }>`
      select count(*) || ':' || coalesce(md5(string_agg(t.xmin::text || t::text, ',' order by t.ctid)), '') as digest
      from ${sql.table(name)} t`.execute(db)
    digests[name] = table!.digest
  }
  return digests
}
