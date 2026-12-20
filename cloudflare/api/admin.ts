/**
 * The owner's numbers: GET /api/admin/stats?days=30 with `Authorization: Bearer <key>`, the key equal to the Worker
 * secret ADMIN_KEY. Without the secret, or with any other key, the route answers as any unknown path does, so it does
 * not reveal itself (index.ts, which also limits how often one address may try).
 * It reads the usage totals and their extras (usage.ts), the boards, the race results and the player accounts' counts; a
 * part whose table or column is not there yet (an older database) reads as null or zero, and the rest still answers. About thirty reads,
 * run side by side after one that asks whether the usage rows count laps yet.
 */
import { summaryThrough, usageDays, type UsageSummary } from "./usage-summary";
import trackIndex from "../../public/tracks/index.json";
import { checkAwardInput, grantAward, listAwards, revokeAward, type AdminAward } from "./awards";
import { deleteDriverLaps, deleteLaps, driverNameKey } from "./board";
import { deleteBannedCareers } from "./career-board";
import { rollUpUsage, utcDay } from "./usage";
import type { D1Database, R2Bucket } from "./types";

type Answer = { status: number; body: unknown };

export interface AdminDeps {
  db: D1Database;
  now: () => number;
  /** The next open race and who is waiting for it; absent when the races are off */
  nextRace?: () => Promise<{ startsMs: number; waiting: number }>;
  /** The player accounts' database (accounts/), for their counts; absent when accounts are off */
  accountsDb?: D1Database;
  /** The pause before a read the busy database turned away is tried again (checks pass one that doesn't wait) */
  wait?: (ms: number) => Promise<void>;
}

const DAY_MS = 86_400_000;
export const DEFAULT_STATS_DAYS = 30;
export const MAX_STATS_DAYS = 90;
/** Rows per top list: ids are checked for shape only, so a long tail of junk stays out */
const TOP = 50;
/** Circuit ids read before the ones in the game are set aside: past every circuit this game has had, with room for junk */
const ALL_CIRCUITS = 500;

/** The circuits this build has: the list the game reads (public/tracks/index.json), the Worker deployed with it */
export const CIRCUIT_IDS: ReadonlySet<string> = new Set((trackIndex as { id: string }[]).map((t) => t.id));

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/**
 * True when `given` is the admin key; never true without a secret. Both are hashed first, so the comparison runs over
 * 32 bytes whatever either length, and every byte is compared (no early exit): its time says nothing about the key.
 */
export async function adminKeyMatches(given: string | null, secret: string | undefined): Promise<boolean> {
  if (!secret || given === null) return false;
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Days in the range asked for: a whole number of 1 to 90, else 30 */
export function statsDays(raw: string | null): number {
  const days = Number(raw);
  return raw !== null && Number.isInteger(days) && days >= 1 && days <= MAX_STATS_DAYS ? days : DEFAULT_STATS_DAYS;
}

export interface UsageTotal {
  sessions: number;
  minutes: number;
}
export type UsageGroup = UsageTotal & { id: string };
/** A usage group with the laps its stretches completed (0 before migration 0006) */
export type LapsGroup = UsageGroup & { laps: number };
/** A count of something by one id (a day, a setting) */
export interface Count {
  id: string;
  n: number;
}

export interface AdminStats {
  ok: true;
  days: number;
  /** First and last UTC day of the range, "2026-11-11" */
  from: string;
  to: string;
  /** The usage rows count laps (migration 0006): without it every laps number here is 0 */
  lapsCounted: boolean;
  totals: UsageTotal & { laps: number };
  /** The same number of days just before the range */
  previous: UsageTotal;
  /** Countries the driving came from in the range (not the "XX" of a request without one) */
  countries: number;
  perDay: (UsageTotal & { day: string; laps: number; countries: number })[];
  byCircuit: LapsGroup[];
  byCar: LapsGroup[];
  byMode: LapsGroup[];
  byCountry: LapsGroup[];
  /** The circuits split by mode, most minutes first */
  circuitModes: (UsageTotal & { trackId: string; mode: string })[];
  /** Circuits driven in the range that the game no longer has (not in CIRCUIT_IDS): old clients, or junk */
  retired: (LapsGroup & { lastDay: string })[];
  /** Sessions a day on those circuits */
  retiredPerDay: { day: string; sessions: number }[];
  /** What the driving was done with, each field on its own; null before migration 0004 */
  extras: {
    input: UsageGroup[];
    device: UsageGroup[];
    weather: UsageGroup[];
    assists: UsageGroup[];
    build: UsageGroup[];
    /**
     * How the game ran (usage-render.ts): the renderer, the preset chosen, the frame-rate, hitch and stutter bands,
     * what held the frame rate, the frame-rate band with the kind of screen, the GPU's maker. Absent from a Worker older
     * than them; empty until clients that send them report
     */
    renderer?: UsageGroup[];
    quality?: UsageGroup[];
    fps?: UsageGroup[];
    hitches?: UsageGroup[];
    stutter?: UsageGroup[];
    hold?: UsageGroup[];
    fps_device?: UsageGroup[];
    fps_quality?: UsageGroup[];
    auto_step?: UsageGroup[];
    pressure?: UsageGroup[];
    recovery?: UsageGroup[];
    ram?: UsageGroup[];
    cores?: UsageGroup[];
    channel?: UsageGroup[];
    engine?: UsageGroup[];
    gpu?: UsageGroup[];
  } | null;
  /** Daily hardware & stability counts from `usage_extra` over the range (for deploy before/after trends); null before migration 0004 */
  hardwarePerDay?: { day: string; name: string; value: string; sessions: number }[] | null;
  /**
   * The builds sessions ran on, per day, and the day each build was first reported (over all time, so a build from
   * before the range keeps its real age) with its sessions that day and that day's sessions on any build; null before
   * migration 0004
   */
  builds: { perDay: (UsageTotal & { day: string; build: string })[]; firstSeen: { build: string; day: string; sessions: number; dayTotal: number }[] } | null;
  board: {
    /** Claimed driver names, and those seen on the boards in the range */
    drivers: number;
    driversActive: number;
    /** Names first claimed in the range, and names claimed before it that were seen in it */
    driversNew: number;
    driversReturning: number;
    /**
     * Names that uploaded again a day or more after they were claimed (all time), and the names claimed at least a day
     * ago, who could have
     */
    cameBack: number;
    cameBackOf: number;
    /** Names claimed per UTC day in the range */
    namesPerDay: Count[];
    laps: number;
    lapsInRange: number;
    /** Times still on the boards, by the UTC day each was set (a newer best replaces an older one) */
    lapsPerDay: Count[];
    /** Times set in the range by what they were driven with */
    lapsBy: { assists: Count[]; realism: Count[]; surface: Count[]; compound: Count[] };
    /** Times set in the range by their class: assists, realism and surface together, most first */
    lapsByClass: { assists: string; realism: string; surface: string; n: number }[];
    /** Laps and drivers on each board (circuit, car, physics revision, '' or a weekly challenge) */
    boards: { trackId: string; vehicle: string; physics: number; event: string; laps: number; drivers: number }[];
    /** Most times set in the range, under the names the boards show */
    topDrivers: { name: string; laps: number; boards: number }[];
    /** The weekly challenges, newest first: times on each board and the drivers who set them */
    challenges: { event: string; laps: number; drivers: number }[];
  };
  /** Finished races in the range; null before race results are stored */
  races: {
    open: number;
    room: number;
    /** Cars classified, and those of them that did not finish. Every car is a player: the race server has no AI */
    cars: number;
    dnf: number;
    /** Cars whose name its driver key proved, and how many names those were */
    proven: number;
    drivers: number;
    /** The smallest and the largest grid */
    fieldMin: number;
    fieldMax: number;
    perDay: { day: string; races: number; cars: number; dnf: number }[];
    perWeek: { week: string; races: number; cars: number }[];
    byCircuit: { trackId: string; vehicle: string; races: number }[];
    /** Most wins, then podiums, then starts, under the names raced with */
    topDrivers: { name: string; races: number; wins: number; podiums: number }[];
  } | null;
  /** The next open race and who is waiting for it, right now; null when the races are off */
  live: { startsMs: number; waiting: number } | null;
  /**
   * Player accounts, counts only: all of them, those with each way in (an account with two counts under both), those
   * with a cloud save, and those made in the last 7 days; null when accounts are off or their database can't be read
   */
  accounts: {
    total: number;
    byProvider: { discord: number; google: number; steam: number; passkey: number };
    withSave: number;
    last7d: number;
  } | null;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const total = (r: { sessions?: unknown; minutes?: unknown }): UsageTotal => ({ sessions: num(r.sessions), minutes: Math.round(num(r.minutes) * 10) / 10 });
const counts = (rows: { id: unknown; n: unknown }[]): Count[] => rows.map((r) => ({ id: String(r.id), n: num(r.n) }));
/** The UTC day of a time in ms, in SQL */
const DAY_OF = (column: string) => `strftime('%Y-%m-%d', ${column} / 1000, 'unixepoch')`;

/** Null when the read fails: a table from a later migration that is not there yet */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/**
 * The read from a later migration's tables (`kept`), or the older read where the database doesn't have them yet; any
 * other fault (the database busy) goes up as it is
 */
async function keptOr<T>(kept: () => Promise<T>, older: () => Promise<T>): Promise<T> {
  try {
    return await kept();
  } catch (err) {
    if (!/no such (table|column)/i.test(err instanceof Error ? err.message : String(err))) throw err;
    return older();
  }
}

/** D1 turns queries away for a few seconds when the database is busy: "D1 DB is overloaded" (code 7429) */
export function isOverloaded(err: unknown): boolean {
  return err instanceof Error && /overloaded|7429/i.test(err.message);
}
/** The pauses before a read the busy database turned away is tried again (ms) */
const BUSY_RETRY_MS = [1500, 4000] as const;

type InTurn<T extends readonly (() => unknown)[]> = { -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> };
/**
 * The reads one after another, not side by side: about thirty at once over a month of laps came to more than the
 * database takes in its 10 s window (5 Dec 2026), so the page could not open on its default range
 */
async function inTurn<const T extends readonly (() => unknown)[]>(reads: T): Promise<InTurn<T>> {
  const out: unknown[] = [];
  for (const read of reads) out.push(await read());
  return out as InTurn<T>;
}

export async function adminStats(deps: AdminDeps, url: URL): Promise<Answer> {
  const days = statsDays(url.searchParams.get("days"));
  const nowMs = deps.now();
  const to = utcDay(nowMs);
  const from = utcDay(nowMs - (days - 1) * DAY_MS);
  const before = utcDay(nowMs - (2 * days - 1) * DAY_MS);
  const sinceMs = Date.parse(`${from}T00:00:00Z`);
  const db = deps.db;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // A read the busy database turned away is tried again, twice, after a pause; any other fault goes straight up
  const busyRetried = async <T>(read: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read();
      } catch (err) {
        if (attempt >= BUSY_RETRY_MS.length || !isOverloaded(err)) throw err;
        await wait(BUSY_RETRY_MS[attempt]);
      }
    }
  };
  const all = <T>(sql: string, ...binds: unknown[]): Promise<T[]> => busyRetried(async () => (await db.prepare(sql).bind(...binds).all<T>()).results);
  const first = <T>(sql: string, ...binds: unknown[]): Promise<T> => busyRetried(async () => ((await db.prepare(sql).bind(...binds).first<T>()) ?? {}) as T);

  // The other side's numbers (the race server, the accounts' own database) are read meanwhile
  const live = deps.nextRace ? orNull(deps.nextRace) : Promise.resolve(null);
  const accountsDb = deps.accountsDb;
  const accounts = accountsDb ? orNull(() => accountCounts(accountsDb, nowMs)) : Promise.resolve(null);

  // The extras of the reports still waiting to be added up go in first, so the numbers below are to the minute
  await orNull(() => rollUpUsage(db));
  // The laps column comes with migration 0006: until then each read below counts none
  const lapsCounted = (await orNull(() => busyRetried(() => db.prepare("SELECT laps FROM usage_daily LIMIT 1").all()))) !== null;
  const LAPS = lapsCounted ? "SUM(laps)" : "0";
  const withLaps = (r: { id: unknown; sessions?: unknown; minutes?: unknown; laps?: unknown }): LapsGroup => ({ id: String(r.id), ...total(r), laps: num(r.laps) });

  // Finished days from their summaries (migration 0026), the days after from the raw rows
  const through = await busyRetried(() => summaryThrough(db));
  const usageOf = (grouping: UsageSummary, lo: string, hi = "") => usageDays(grouping, through, LAPS, lo, hi);

  // Four reads of the usage rows, not eight (each raw read takes every row of its days, ~20k a day by Dec 2026): the totals,
  // the days, the circuits and the modes are added up below from one read by day, circuit and mode, and the countries
  // from one by day and country
  const usage = () => inTurn([
    () => {
      const d = usageOf("track_mode", before, from);
      return first<{ sessions: number; minutes: number }>(`SELECT SUM(sessions) AS sessions, SUM(minutes) AS minutes FROM (${d.sql})`, ...d.binds);
    },
    () => {
      const d = usageOf("track_mode", from);
      return all<{ day: string; trackId: string; mode: string; sessions: number; minutes: number; laps: number }>(
        `SELECT day, track_id AS trackId, mode, sessions, minutes, laps FROM (${d.sql}) ORDER BY day`,
        ...d.binds,
      );
    },
    () => {
      const d = usageOf("country", from);
      return all<{ day: string; id: string; sessions: number; minutes: number; laps: number }>(
        `SELECT day, country AS id, sessions, minutes, laps FROM (${d.sql}) ORDER BY day`,
        ...d.binds,
      );
    },
    async () => {
      const d = usageOf("vehicle", from);
      const rows = await all<{ id: string; sessions: number; minutes: number; laps: number }>(
        `SELECT vehicle AS id, SUM(sessions) AS sessions, SUM(minutes) AS minutes, SUM(laps) AS laps FROM (${d.sql}) GROUP BY vehicle ORDER BY minutes DESC LIMIT ${TOP}`,
        ...d.binds,
      );
      return rows.map(withLaps);
    },
    () => orNull(() =>
      all<{ name: string; value: string; sessions: number; minutes: number }>(
        "SELECT name, value, SUM(sessions) AS sessions, SUM(minutes) AS minutes FROM usage_extra WHERE day >= ? GROUP BY name, value ORDER BY minutes DESC",
        from,
      ),
    ),
    () => orNull(() =>
      all<{ day: string; name: string; value: string; sessions: number }>(
        "SELECT day, name, value, sessions FROM usage_extra WHERE day >= ? AND name IN ('fps_device', 'renderer', 'stutter', 'hitches', 'hold', 'auto_step', 'recovery') ORDER BY day, name, value",
        from,
      ),
    ),
    () => orNull(() =>
      inTurn([
        () => all<{ day: string; build: string; sessions: number; minutes: number }>(
          "SELECT day, value AS build, sessions, minutes FROM usage_extra WHERE name = 'build' AND day >= ? ORDER BY day, sessions DESC",
          from,
        ),
        // Over all time, for the builds seen in the range only: each one's first day, with its sessions that day and that
        // day's sessions on any build (a first day before the range is out of the per-day rows)
        () => all<{ build: string; day: string; sessions: number; dayTotal: number }>(
          "SELECT f.build AS build, f.day AS day, e.sessions AS sessions, (SELECT SUM(t.sessions) FROM usage_extra t WHERE t.name = 'build' AND t.day = f.day) AS dayTotal FROM (SELECT value AS build, MIN(day) AS day FROM usage_extra WHERE name = 'build' AND value IN (SELECT value FROM usage_extra WHERE name = 'build' AND day >= ?) GROUP BY value) f JOIN usage_extra e ON e.name = 'build' AND e.value = f.build AND e.day = f.day",
          from,
        ),
      ]),
    ),
  ]);

  // Five reads of the times, not ten: the counts by kind and class come from one pass, every time on the boards from
  // the boards' own counts, the times in the range from the days'
  const board = () => inTurn([
    () => first<{ total: number; active: number; fresh: number; back: number; cameBack: number; cameBackOf: number }>(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN claimed_at >= ? THEN 1 ELSE 0 END) AS fresh, SUM(CASE WHEN claimed_at < ? AND last_seen >= ? THEN 1 ELSE 0 END) AS back, SUM(CASE WHEN last_seen - claimed_at >= ? THEN 1 ELSE 0 END) AS cameBack, SUM(CASE WHEN claimed_at <= ? THEN 1 ELSE 0 END) AS cameBackOf FROM drivers",
      sinceMs,
      sinceMs,
      sinceMs,
      sinceMs,
      DAY_MS,
      nowMs - DAY_MS,
    ),
    () => all<{ id: string; n: number }>(`SELECT ${DAY_OF("claimed_at")} AS id, COUNT(*) AS n FROM drivers WHERE claimed_at >= ? GROUP BY 1 ORDER BY 1`, sinceMs),
    // The range's times by day and by kind in one pass: the days and the kinds are added up below
    () => all<{ day: string; assists: string; realism: string; surface: string; compound: string; n: number }>(
      `SELECT ${DAY_OF("created_at")} AS day, assists, realism, surface, compound, COUNT(*) AS n FROM laps WHERE created_at >= ? GROUP BY 1, 2, 3, 4, 5 ORDER BY 1`,
      sinceMs,
    ),
    // Every board (the most driven are kept below), from the boards' own counts (migrations 0017, 0023): counted from the
    // laps, every lap on every board was read for each page view
    () => keptOr(
      () => all<{ track_id: string; vehicle: string; physics: number; event: string; laps: number; drivers: number }>(
        "SELECT track_id, vehicle, physics, event, SUM(laps) AS laps, SUM(drivers) AS drivers FROM board_counts GROUP BY track_id, vehicle, physics, event HAVING SUM(laps) > 0",
      ),
      () => all<{ track_id: string; vehicle: string; physics: number; event: string; laps: number; drivers: number }>(
        "SELECT track_id, vehicle, physics, event, COUNT(*) AS laps, COUNT(DISTINCT name_key) AS drivers FROM laps GROUP BY track_id, vehicle, physics, event",
      ),
    ),
    () => all<{ name: string; laps: number; boards: number }>(
      "SELECT MAX(driver_name) AS name, COUNT(*) AS laps, COUNT(DISTINCT track_id || '|' || vehicle) AS boards FROM laps WHERE created_at >= ? GROUP BY name_key ORDER BY laps DESC, name LIMIT 10",
      sinceMs,
    ),
    // The last eight challenges: their boards from the counts' event index, their drivers from those boards' kept rows
    () => keptOr(
      () => all<{ event: string; laps: number; drivers: number }>(
        "WITH ev AS (SELECT DISTINCT event FROM board_counts WHERE event != '' AND drivers > 0 ORDER BY event DESC LIMIT 8), " +
          "boards AS (SELECT track_id, vehicle, physics, event, laps FROM board_counts WHERE event IN (SELECT event FROM ev) AND drivers > 0) " +
          "SELECT ev.event AS event, (SELECT SUM(laps) FROM boards WHERE boards.event = ev.event) AS laps, " +
          "(SELECT COUNT(DISTINCT b.name_key) FROM boards JOIN board_best b ON b.track_id = boards.track_id AND b.vehicle = boards.vehicle AND b.physics = boards.physics AND b.event = boards.event WHERE boards.event = ev.event) AS drivers " +
          "FROM ev ORDER BY ev.event DESC",
      ),
      () => all<{ event: string; laps: number; drivers: number }>(
        "SELECT event, COUNT(*) AS laps, COUNT(DISTINCT name_key) AS drivers FROM laps WHERE event != '' GROUP BY event ORDER BY event DESC LIMIT 8",
      ),
    ),
  ]);

  // The race results come from a migration of their own (0002_race_results.sql): absent, there is nothing to count
  const races = () => orNull(() =>
    inTurn([
      () => all<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM races WHERE finished_ms >= ? GROUP BY kind", sinceMs),
      () => first<{ cars: number; dnf: number; proven: number; drivers: number }>(
        "SELECT COUNT(*) AS cars, SUM(CASE WHEN race_cars.dnf != 0 THEN 1 ELSE 0 END) AS dnf, SUM(CASE WHEN race_cars.name_key IS NOT NULL THEN 1 ELSE 0 END) AS proven, COUNT(DISTINCT race_cars.name_key) AS drivers FROM race_cars JOIN races ON races.id = race_cars.race_id WHERE races.finished_ms >= ?",
        sinceMs,
      ),
      () => first<{ fieldMin: number; fieldMax: number }>(
        "SELECT MIN(n) AS fieldMin, MAX(n) AS fieldMax FROM (SELECT COUNT(*) AS n FROM race_cars JOIN races ON races.id = race_cars.race_id WHERE races.finished_ms >= ? GROUP BY race_cars.race_id)",
        sinceMs,
      ),
      () => all<{ day: string; races: number; cars: number; dnf: number }>(
        `SELECT ${DAY_OF("races.finished_ms")} AS day, COUNT(DISTINCT races.id) AS races, COUNT(race_cars.race_id) AS cars, SUM(CASE WHEN race_cars.dnf != 0 THEN 1 ELSE 0 END) AS dnf FROM races LEFT JOIN race_cars ON race_cars.race_id = races.id WHERE races.finished_ms >= ? GROUP BY 1 ORDER BY 1`,
        sinceMs,
      ),
      () => all<{ week: string; races: number; cars: number }>(
        "SELECT races.week AS week, COUNT(DISTINCT races.id) AS races, COUNT(race_cars.race_id) AS cars FROM races LEFT JOIN race_cars ON race_cars.race_id = races.id WHERE races.finished_ms >= ? GROUP BY races.week ORDER BY races.week",
        sinceMs,
      ),
      () => all<{ trackId: string; vehicle: string; races: number }>(
        "SELECT track_id AS trackId, vehicle, COUNT(*) AS races FROM races WHERE finished_ms >= ? GROUP BY track_id, vehicle ORDER BY races DESC LIMIT 10",
        sinceMs,
      ),
      () => all<{ name: string; races: number; wins: number; podiums: number }>(
        // A car with no name of its own (or a refused one) races as "Driver": those are many people, not one driver
        "SELECT MAX(race_cars.name) AS name, COUNT(*) AS races, SUM(CASE WHEN race_cars.position = 1 AND race_cars.dnf = 0 THEN 1 ELSE 0 END) AS wins, SUM(CASE WHEN race_cars.position <= 3 AND race_cars.dnf = 0 THEN 1 ELSE 0 END) AS podiums FROM race_cars JOIN races ON races.id = race_cars.race_id WHERE races.finished_ms >= ? AND NOT (race_cars.name_key IS NULL AND race_cars.name = 'Driver') GROUP BY COALESCE(race_cars.name_key, race_cars.name) ORDER BY wins DESC, podiums DESC, races DESC, name LIMIT 10",
        sinceMs,
      ),
    ]),
  );

  const [prevSums, circuitModeDays, countryDays, byCar, extraRows, hwDayRows, buildRows] = await usage();
  const [names, namesPerDay, lapDays, everyBoard, topDrivers, challenges] = await board();

  // Added up from the read by day, circuit and mode: the range's totals, each day's, each circuit's day, each mode's and
  // each circuit's mode. The sums are added as the database adds them and rounded once, at the end
  type Sum = { sessions: number; minutes: number; laps: number };
  const add = <K,>(into: Map<K, Sum>, key: K, r: { sessions?: unknown; minutes?: unknown; laps?: unknown }) => {
    const c = into.get(key) ?? { sessions: 0, minutes: 0, laps: 0 };
    c.sessions += num(r.sessions);
    c.minutes += num(r.minutes);
    c.laps += num(r.laps);
    into.set(key, c);
  };
  const sums: Sum = { sessions: 0, minutes: 0, laps: 0 };
  const dayTotals = new Map<string, Sum>();
  const circuitDayTotals = new Map<string, Sum & { day: string; trackId: string }>();
  const modeTotals = new Map<string, Sum>();
  const circuitModeTotals = new Map<string, Sum & { trackId: string; mode: string }>();
  for (const r of circuitModeDays) {
    sums.sessions += num(r.sessions);
    sums.minutes += num(r.minutes);
    sums.laps += num(r.laps);
    add(dayTotals, String(r.day), r);
    const cd = `${r.day}|${r.trackId}`;
    if (!circuitDayTotals.has(cd)) circuitDayTotals.set(cd, { day: String(r.day), trackId: String(r.trackId), sessions: 0, minutes: 0, laps: 0 });
    add(circuitDayTotals as Map<string, Sum>, cd, r);
    add(modeTotals, String(r.mode), r);
    const cm = `${r.trackId}|${r.mode}`;
    if (!circuitModeTotals.has(cm)) circuitModeTotals.set(cm, { trackId: String(r.trackId), mode: String(r.mode), sessions: 0, minutes: 0, laps: 0 });
    add(circuitModeTotals as Map<string, Sum>, cm, r);
  }
  const circuitDays = [...circuitDayTotals.values()];
  const mostMinutes = <T extends { minutes: number }>(rows: T[], top: number) => rows.sort((a, b) => b.minutes - a.minutes).slice(0, top);
  const byMode = mostMinutes([...modeTotals].map(([id, t]) => ({ id, ...t })), TOP).map(withLaps);
  const circuitModes = mostMinutes([...circuitModeTotals.values()], TOP * 5);
  // From the read by day and country: each day's countries, every country of the range and the most driven
  const dayCountries = new Map<string, number>();
  const countryTotals = new Map<string, Sum>();
  for (const r of countryDays) {
    if (r.id !== "XX") dayCountries.set(String(r.day), (dayCountries.get(String(r.day)) ?? 0) + 1);
    add(countryTotals, String(r.id), r);
  }
  const countries = { n: [...countryTotals.keys()].filter((c) => c !== "XX").length };
  const byCountry = mostMinutes([...countryTotals].map(([id, t]) => ({ id, ...t })), TOP).map(withLaps);
  const perDay = [...dayTotals].map(([day, t]) => ({ day, ...t, countries: dayCountries.get(day) ?? 0 }));
  // The range's times by day, and by kind, from the one pass
  const lapsPerDayMap = new Map<string, number>();
  const lapKindMap = new Map<string, { assists: string; realism: string; surface: string; compound: string; n: number }>();
  for (const r of lapDays) {
    lapsPerDayMap.set(String(r.day), (lapsPerDayMap.get(String(r.day)) ?? 0) + num(r.n));
    const k = JSON.stringify([r.assists, r.realism, r.surface, r.compound]);
    const c = lapKindMap.get(k) ?? { assists: String(r.assists), realism: String(r.realism), surface: String(r.surface), compound: String(r.compound), n: 0 };
    c.n += num(r.n);
    lapKindMap.set(k, c);
  }
  const lapsPerDay = [...lapsPerDayMap].map(([id, n]) => ({ id, n }));
  // In the order a GROUP BY of the kinds gives, so classes with as many times keep their places
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const lapKinds = [...lapKindMap.values()].sort(
    (a, b) => byText(a.assists, b.assists) || byText(a.realism, b.realism) || byText(a.surface, b.surface) || byText(a.compound, b.compound),
  );
  const raceRows = await races();
  const [liveNow, accountNumbers] = await Promise.all([live, accounts]);

  const extra = (name: string): UsageGroup[] => (extraRows ?? []).filter((r) => r.name === name).map((r) => ({ id: String(r.value), ...total(r) }));
  const inGame = (id: unknown) => CIRCUIT_IDS.has(String(id));

  // Each circuit's totals over the range, from its days, most minutes first
  const byTrack = new Map<string, { id: string; sessions: number; minutes: number; laps: number; lastDay: string }>();
  for (const r of circuitDays) {
    const id = String(r.trackId);
    const c = byTrack.get(id) ?? { id, sessions: 0, minutes: 0, laps: 0, lastDay: "" };
    c.sessions += num(r.sessions);
    c.minutes += num(r.minutes);
    c.laps += num(r.laps);
    if (String(r.day) > c.lastDay) c.lastDay = String(r.day);
    byTrack.set(id, c);
  }
  const circuits = [...byTrack.values()].sort((a, b) => b.minutes - a.minutes).slice(0, ALL_CIRCUITS);

  // The times in the range by each of their kinds, and by class (assists, realism, surface), from the one pass
  const lapsBy = (dim: "assists" | "realism" | "surface" | "compound"): Count[] => {
    const by = new Map<string, number>();
    for (const r of lapKinds) by.set(String(r[dim]), (by.get(String(r[dim])) ?? 0) + num(r.n));
    return [...by].map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n);
  };
  const classes = new Map<string, { assists: string; realism: string; surface: string; n: number }>();
  for (const r of lapKinds) {
    const key = JSON.stringify([r.assists, r.realism, r.surface]);
    const c = classes.get(key) ?? { assists: String(r.assists), realism: String(r.realism), surface: String(r.surface), n: 0 };
    c.n += num(r.n);
    classes.set(key, c);
  }
  const lapsByClass = [...classes.values()].sort((a, b) => b.n - a.n).slice(0, 20);
  const lapsTotal = everyBoard.reduce((n, b) => n + num(b.laps), 0);
  const lapsInRange = lapsPerDay.reduce((n, d) => n + num(d.n), 0);
  const boards = [...everyBoard].sort((a, b) => num(b.laps) - num(a.laps)).slice(0, TOP);

  const retiredPerDay = new Map<string, number>();
  for (const r of circuitDays) if (!inGame(r.trackId)) retiredPerDay.set(String(r.day), (retiredPerDay.get(String(r.day)) ?? 0) + num(r.sessions));

  let raceStats: AdminStats["races"] = null;
  if (raceRows) {
    const [kinds, cars, field, racesPerDay, perWeek, byRaceCircuit, raceDrivers] = raceRows;
    const of = (kind: string) => num(kinds.find((k) => k.kind === kind)?.n);
    raceStats = {
      open: of("open"),
      room: of("room"),
      cars: num(cars.cars),
      dnf: num(cars.dnf),
      proven: num(cars.proven),
      drivers: num(cars.drivers),
      fieldMin: num(field.fieldMin),
      fieldMax: num(field.fieldMax),
      perDay: racesPerDay.map((d) => ({ day: String(d.day), races: num(d.races), cars: num(d.cars), dnf: num(d.dnf) })),
      perWeek: perWeek.map((w) => ({ week: String(w.week), races: num(w.races), cars: num(w.cars) })),
      byCircuit: byRaceCircuit.map((r) => ({ trackId: String(r.trackId), vehicle: String(r.vehicle), races: num(r.races) })),
      topDrivers: raceDrivers.map((d) => ({ name: String(d.name), races: num(d.races), wins: num(d.wins), podiums: num(d.podiums) })),
    };
  }

  const body: AdminStats = {
    ok: true,
    days,
    from,
    to,
    lapsCounted,
    totals: { ...total(sums), laps: lapsCounted ? num(sums.laps) : 0 },
    previous: total(prevSums),
    countries: num(countries.n),
    perDay: perDay.map((r) => ({ day: String(r.day), ...total(r), laps: num(r.laps), countries: num(r.countries) })),
    byCircuit: circuits.slice(0, TOP).map(withLaps),
    byCar,
    byMode,
    byCountry,
    circuitModes: circuitModes.map((r) => ({ trackId: String(r.trackId), mode: String(r.mode), ...total(r) })),
    retired: circuits
      .filter((r) => !inGame(r.id))
      .sort((a, b) => num(b.sessions) - num(a.sessions))
      .slice(0, TOP)
      .map((r) => ({ ...withLaps(r), lastDay: String(r.lastDay) })),
    retiredPerDay: [...retiredPerDay].map(([day, sessions]) => ({ day, sessions })),
    extras: extraRows
      ? {
          input: extra("input"),
          device: extra("device"),
          weather: extra("weather"),
          assists: extra("assists"),
          build: extra("build").slice(0, 10),
          renderer: extra("renderer"),
          quality: extra("quality"),
          fps: extra("fps"),
          hitches: extra("hitches"),
          stutter: extra("stutter"),
          hold: extra("hold"),
          fps_device: extra("fps_device"),
          fps_quality: extra("fps_quality"),
          auto_step: extra("auto_step"),
          pressure: extra("pressure"),
          recovery: extra("recovery"),
          ram: extra("ram"),
          cores: extra("cores"),
          channel: extra("channel"),
          engine: extra("engine"),
          gpu: extra("gpu"),
        }
      : null,
    hardwarePerDay: hwDayRows
      ? hwDayRows.map((r) => ({ day: String(r.day), name: String(r.name), value: String(r.value), sessions: num(r.sessions) }))
      : null,
    builds: buildRows
      ? {
          perDay: buildRows[0].map((r) => ({ day: String(r.day), build: String(r.build), ...total(r) })),
          firstSeen: buildRows[1].map((r) => ({ build: String(r.build), day: String(r.day), sessions: num(r.sessions), dayTotal: num(r.dayTotal) })),
        }
      : null,
    board: {
      drivers: num(names.total),
      driversActive: num(names.active),
      driversNew: num(names.fresh),
      driversReturning: num(names.back),
      cameBack: num(names.cameBack),
      cameBackOf: num(names.cameBackOf),
      namesPerDay: counts(namesPerDay),
      laps: lapsTotal,
      lapsInRange,
      lapsPerDay: counts(lapsPerDay),
      lapsBy: { assists: lapsBy("assists"), realism: lapsBy("realism"), surface: lapsBy("surface"), compound: lapsBy("compound") },
      lapsByClass,
      boards: boards.map((b) => ({ trackId: b.track_id, vehicle: b.vehicle, physics: num(b.physics), event: b.event, laps: num(b.laps), drivers: num(b.drivers) })),
      topDrivers: topDrivers.map((d) => ({ name: String(d.name), laps: num(d.laps), boards: num(d.boards) })),
      challenges: challenges.map((c) => ({ event: String(c.event), laps: num(c.laps), drivers: num(c.drivers) })),
    },
    races: raceStats,
    live: liveNow,
    accounts: accountNumbers,
  };
  return { status: 200, body };
}

/** The player accounts' counts (AdminStats `accounts`): four reads of the accounts database, nothing about anyone */
async function accountCounts(db: D1Database, nowMs: number): Promise<NonNullable<AdminStats["accounts"]>> {
  const [accounts, providers, passkeys, saves] = await db.batch([
    db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS fresh FROM accounts").bind(nowMs - 7 * DAY_MS),
    db.prepare("SELECT provider, COUNT(DISTINCT account_id) AS n FROM identities GROUP BY provider"),
    db.prepare("SELECT COUNT(DISTINCT account_id) AS n FROM passkeys"),
    db.prepare("SELECT COUNT(*) AS n FROM saves"),
  ]);
  const totals = (accounts.results[0] ?? {}) as { total?: unknown; fresh?: unknown };
  const by = (provider: string) => num((providers.results as { provider: string; n: unknown }[]).find((r) => r.provider === provider)?.n);
  return {
    total: num(totals.total),
    byProvider: { discord: by("discord"), google: by("google"), steam: by("steam"), passkey: num((passkeys.results[0] as { n?: unknown } | undefined)?.n) },
    withSave: num((saves.results[0] as { n?: unknown } | undefined)?.n),
    last7d: num(totals.fresh),
  };
}

export interface AdminAwardsBody {
  ok: true;
  awards: AdminAward[];
  drivers: { nameKey: string; name: string }[];
  /** False before migration 0008 is applied */
  ready: boolean;
}

const MAX_AWARD_BODY_BYTES = 2048;

/** GET /api/admin/awards?q=&all=1: manual badges (or every row with all=1) and optional driver search */
export async function adminListAwards(db: D1Database, url: URL): Promise<Answer> {
  const q = url.searchParams.get("q") ?? undefined;
  const all = url.searchParams.get("all") === "1";
  let result: Awaited<ReturnType<typeof listAwards>>;
  try {
    result = await listAwards(db, { all, q });
  } catch (err) {
    // Only a database without the table is "not ready": any other fault (the database busy) said "needs migration
    // 0008" on a database that had it for weeks, and hid the real error. Those go up as a fault, shown as one
    if (!/no such table/i.test(err instanceof Error ? err.message : String(err))) throw err;
    const body: AdminAwardsBody = { ok: true, awards: [], drivers: [], ready: false };
    return { status: 200, body };
  }
  const body: AdminAwardsBody = { ok: true, awards: result.awards, drivers: result.drivers, ready: true };
  return { status: 200, body };
}

/** POST /api/admin/awards: grant a manual badge (defaults to bulb) */
export async function adminGrantAward(db: D1Database, request: Request, nowMs: number): Promise<Answer> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_AWARD_BODY_BYTES) return { status: 413, body: { ok: false, error: "Body is too large" } };
  const text = await request.text();
  if (text.length > MAX_AWARD_BODY_BYTES) return { status: 413, body: { ok: false, error: "Body is too large" } };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: 400, body: { ok: false, error: "Body is not valid JSON" } };
  }
  const checked = checkAwardInput(raw);
  if (!checked.ok) return { status: 400, body: { ok: false, error: checked.error } };
  const award = await grantAward(db, checked.award, nowMs);
  if (!award) return { status: 500, body: { ok: false, error: "The badge could not be saved" } };
  return { status: 200, body: { ok: true, award } };
}

/** DELETE /api/admin/awards/:id: revoke an award by its row id */
export async function adminRevokeAward(db: D1Database, id: number): Promise<Answer> {
  if (!Number.isInteger(id) || id < 1) return { status: 400, body: { ok: false, error: "Invalid award id" } };
  const removed = await revokeAward(db, id);
  if (removed === 0) return { status: 404, body: { ok: false, error: "Award not found" } };
  return { status: 200, body: { ok: true, id } };
}

const LAP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * DELETE /api/admin/laps/:id: delete a lap (and its ghost) and invalidate any archived `auto` weekly podium rows
 * for its (event, physics) so the next Hall of Fame / badges read re-archives cleanly from valid laps.
 */
export async function adminDeleteLap(db: D1Database, ghosts: R2Bucket | undefined, id: string): Promise<Answer> {
  if (!LAP_ID_RE.test(id)) return { status: 400, body: { ok: false, error: "Invalid lap id" } };
  const removed = await deleteLaps({ db, ghosts }, [id], { refreshAutoAwards: true });
  if (removed === 0) return { status: 404, body: { ok: false, error: "Lap not found" } };
  return { status: 200, body: { ok: true, id } };
}

/**
 * DELETE /api/admin/drivers/:name/laps: clear all laps for a driver (and their ghosts) and invalidate any archived
 * `auto` weekly podium rows they held so affected weeks re-archive cleanly on the next read.
 */
export async function adminClearDriverLaps(db: D1Database, ghosts: R2Bucket | undefined, rawName: string): Promise<Answer> {
  const nameKey = driverNameKey(rawName);
  if (!nameKey || nameKey.length > 64) return { status: 400, body: { ok: false, error: "Invalid driver name" } };
  const deleted = await deleteDriverLaps({ db, ghosts }, nameKey);
  return { status: 200, body: { ok: true, nameKey, deleted } };
}

const MAX_BAN_BODY_BYTES = 2048;
const MAX_BAN_REASON = 200;

/**
 * POST /api/admin/bans/:name {reason?}: bars a driver from the online boards (board.ts `isBanned`): the name, the driver
 * key that holds it and that key's account can no longer post laps or rename, and the driver's laps (and ghosts) are
 * deleted as `adminClearDriverLaps` does. A name nobody holds is barred by itself. Banning again updates the row.
 */
export async function adminBanDriver(db: D1Database, ghosts: R2Bucket | undefined, rawName: string, request: Request, nowMs: number): Promise<Answer> {
  const nameKey = driverNameKey(rawName);
  if (!nameKey || nameKey.length > 64) return { status: 400, body: { ok: false, error: "Invalid driver name" } };
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BAN_BODY_BYTES) return { status: 413, body: { ok: false, error: "Body is too large" } };
  const text = await request.text();
  if (text.length > MAX_BAN_BODY_BYTES) return { status: 413, body: { ok: false, error: "Body is too large" } };
  let reason = "";
  if (text.trim()) {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { status: 400, body: { ok: false, error: "Body is not valid JSON" } };
    }
    const r = (raw as { reason?: unknown } | null)?.reason;
    if (r !== undefined && typeof r !== "string") return { status: 400, body: { ok: false, error: "Invalid reason" } };
    reason = (r ?? "").trim().slice(0, MAX_BAN_REASON);
  }
  // The driver's key and account, where the name is held (the account column only on a database with accounts)
  const owner = await db.prepare("SELECT * FROM drivers WHERE name_key = ?").bind(nameKey).first<{ key_hash?: string; account_id?: string | null }>();
  const keyHash = owner?.key_hash ?? null;
  const accountId = owner?.account_id ?? null;
  await db
    .prepare(
      "INSERT INTO driver_bans (name_key, key_hash, account_id, reason, banned_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (name_key) DO UPDATE SET key_hash = excluded.key_hash, account_id = excluded.account_id, reason = excluded.reason, banned_at = excluded.banned_at"
    )
    .bind(nameKey, keyHash, accountId, reason, nowMs)
    .run();
  const deleted = await deleteDriverLaps({ db, ghosts }, nameKey);
  // Their careers off the career board too (under the name, and any their key or account sent under another)
  await deleteBannedCareers(db, nameKey, keyHash, accountId);
  return { status: 200, body: { ok: true, nameKey, key: keyHash !== null, account: accountId !== null, deleted } };
}

/** GET /api/admin/bans: the barred drivers, newest first (names, reasons and when; never the keys) */
export async function adminListBans(db: D1Database): Promise<Answer> {
  const rows = await db
    .prepare("SELECT name_key, reason, banned_at, key_hash IS NOT NULL AS has_key, account_id IS NOT NULL AS has_account FROM driver_bans ORDER BY banned_at DESC LIMIT 500")
    .all<{ name_key: string; reason: string; banned_at: number; has_key: number; has_account: number }>();
  const bans = rows.results.map((r) => ({ nameKey: r.name_key, reason: r.reason, bannedAt: r.banned_at, key: Boolean(r.has_key), account: Boolean(r.has_account) }));
  return { status: 200, body: { ok: true, bans } };
}

/** DELETE /api/admin/bans/:name: lifts a driver's ban (their deleted laps stay deleted) */
export async function adminLiftBan(db: D1Database, rawName: string): Promise<Answer> {
  const nameKey = driverNameKey(rawName);
  if (!nameKey || nameKey.length > 64) return { status: 400, body: { ok: false, error: "Invalid driver name" } };
  const res = await db.prepare("DELETE FROM driver_bans WHERE name_key = ?").bind(nameKey).run();
  if (!(res.meta?.changes ?? 0)) return { status: 404, body: { ok: false, error: "No ban for that name" } };
  return { status: 200, body: { ok: true, nameKey } };
}
