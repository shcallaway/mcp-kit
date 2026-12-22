// Typed Postgres reads: every result set is parsed with a zod schema at the
// boundary, so a column that drifts fails loudly here instead of leaking an
// unchecked value into the rest of the module.
import type { QueryResult, QueryResultRow } from "pg";
import { z } from "zod";

/** The slice of pg.Pool / pg.PoolClient that typed reads need. */
export interface RowReader {
  query<R extends QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
}

/** Runs `text` and parses every returned row with `schema`. */
export async function queryRows<T>(
  db: RowReader,
  schema: z.ZodType<T>,
  text: string,
  values?: unknown[],
): Promise<T[]> {
  const result = await db.query<Record<string, unknown>>(text, values);
  return z.array(schema).parse(result.rows);
}

/** A nullable column that reads null when the driver returns undefined. */
export const nullableString = z
  .string()
  .nullish()
  .transform((v) => v ?? null);
export const nullableDate = z
  .date()
  .nullish()
  .transform((v) => v ?? null);
export const jsonObject = z.record(z.string(), z.unknown());
