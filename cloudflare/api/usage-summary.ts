/**
 * The usage counter's day-by-day summaries (migration 0026): the hourly cron fills them a finished day at a time, and
 * readers take them up to the last day filled, adding up the raw `usage_daily` rows after it. Before the migration,
 * or before the first day is filled, every read is of the raw rows, as it was.
 */
import type { D1Database } from "./types";

/** A grouping kept per day: its table and the columns it is grouped by */
export const USAGE_SUMMARIES = {
  track_mode: { table: "usage_sum_track_mode", columns: ["track_id", "mode"] },
  country: { table: "usage_sum_country", columns: ["country"] },
  vehicle: { table: "usage_sum_vehicle", columns: ["vehicle"] },
} as const;
export type UsageSummary = keyof typeof USAGE_SUMMARIES;

/** Finished days filled per cron run: the first runs after the migration catch up on the days before it */
export const SUMMARY_DAYS_PER_RUN = 7;
/** Raw rows are kept this many days back (the numbers page reads up to 90) */
export const RAW_KEEP_DAYS = 90;
/** Raw rows deleted per statement, and statements per cron run */
const PRUNE_CHUNK = 5000;
const PRUNE_CHUNKS_PER_RUN = 10;

const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextDay = (day: string) => dayOf(Date.parse(`${day}T00:00:00Z`) + DAY_MS);
const missing = (err: unknown) => /no such table/i.test(err instanceof Error ? err.message : String(err));

/** The last day the summaries hold, '' when none yet; null without the migration */
export async function summaryThrough(db: D1Database): Promise<string | null> {
  try {
    const row = await db.prepare("SELECT through FROM usage_summary_state WHERE id = 1").first<{ through: string }>();
    return row?.through ?? "";
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
}

/**
 * The rows of one grouping per day over [from, to) (to '' for no end): `day`, its columns, `sessions`, `minutes` and
 * `laps`, one row per day and group. From the summaries up to `through`, the raw rows after it. `laps` is the raw
 * rows' laps expression ("SUM(laps)", or "0" before migration 0006). Its binds follow the SQL.
 */
export function usageDays(grouping: UsageSummary, through: string | null, laps: string, from: string, to = ""): { sql: string; binds: unknown[] } {
  const { table, columns } = USAGE_SUMMARIES[grouping];
  const cols = columns.join(", ");
  const range = to ? "day >= ? AND day < ?" : "day >= ?";
  const rangeBinds = to ? [from, to] : [from];
  const raw = `SELECT day, ${cols}, SUM(sessions) AS sessions, SUM(minutes) AS minutes, ${laps} AS laps FROM usage_daily WHERE ${range}`;
  if (!through) return { sql: `${raw} GROUP BY day, ${cols}`, binds: rangeBinds };
  return {
    sql: `SELECT day, ${cols}, sessions, minutes, laps FROM ${table} WHERE ${range} AND day <= ? UNION ALL ${raw} AND day > ? GROUP BY day, ${cols}`,
    binds: [...rangeBinds, through, ...rangeBinds, through],
  };
}

/**
 * The cron's part: fills up to SUMMARY_DAYS_PER_RUN finished days after `through` (a day is finished an hour after
 * its end, so no report still on its way counts on it), then deletes raw rows of summarized days past RAW_KEEP_DAYS.
 * Returns the days filled and the rows deleted. Nothing without the migration.
 */
export async function summarizeUsage(db: D1Database, nowMs: number): Promise<{ days: number; pruned: number }> {
  let through = await summaryThrough(db);
  if (through === null) return { days: 0, pruned: 0 };
  const lastFinished = dayOf(nowMs - 3_600_000 - DAY_MS);
  if (!through) {
    const first = await db.prepare("SELECT MIN(day) AS day FROM usage_daily").first<{ day: string | null }>();
    if (!first?.day) return { days: 0, pruned: 0 };
    through = dayOf(Date.parse(`${first.day}T00:00:00Z`) - DAY_MS);
  }
  let days = 0;
  while (days < SUMMARY_DAYS_PER_RUN && through < lastFinished) {
    const day = nextDay(through);
    const fill = Object.values(USAGE_SUMMARIES).flatMap(({ table, columns }) => {
      const cols = columns.join(", ");
      return [
        db.prepare(`DELETE FROM ${table} WHERE day = ?`).bind(day),
        db
          .prepare(
            `INSERT INTO ${table} (day, ${cols}, sessions, minutes, laps) SELECT day, ${cols}, SUM(sessions), SUM(minutes), SUM(laps) FROM usage_daily WHERE day = ? GROUP BY day, ${cols}`,
          )
          .bind(day),
      ];
    });
    // The day and the mark that says it is filled, all or nothing
    await db.batch([
      ...fill,
      db.prepare("INSERT INTO usage_summary_state (id, through) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET through = excluded.through").bind(day),
    ]);
    through = day;
    days++;
  }
  // Raw rows of days both summarized and past the kept window
  const keepFrom = dayOf(nowMs - RAW_KEEP_DAYS * DAY_MS);
  const pruneBefore = nextDay(through) < keepFrom ? nextDay(through) : keepFrom;
  let pruned = 0;
  for (let i = 0; i < PRUNE_CHUNKS_PER_RUN; i++) {
    const done = await db
      .prepare("DELETE FROM usage_daily WHERE rowid IN (SELECT rowid FROM usage_daily WHERE day < ? LIMIT ?)")
      .bind(pruneBefore, PRUNE_CHUNK)
      .run();
    const n = Number(done.meta?.changes ?? 0);
    pruned += n;
    if (n < PRUNE_CHUNK) break;
  }
  return { days, pruned };
}
