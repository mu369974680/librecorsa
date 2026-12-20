/**
 * The online lap boards, on D1 (rows) and R2 (ghost samples):
 *   POST /api/laps        { rec: LapRecording, driverKey, event? }
 *                         -> { ok: true, rank, total, eventRank?, eventTotal?, eventError? } | { ok: false, error }
 *   GET  /api/laps?track=&vehicle=&physics=&assists=&realism=&surface=&damage=&event=&name=&limit=&offset=&near=
 *                         -> { laps: [...], offset, total, me: { rank, pos, lap, aboveMs } | null, physics: [revisions with laps],
 *                              near?: { pos, laps: [...] }, current?: { <car>: revision } }
 *                            (limit 1 to 100, 20 by default; offset: places skipped, for the pages after the first.
 *                            rank: 1 + the drivers faster, so a tie shares it; pos: the place in the board's order,
 *                            which the pages follow. aboveMs: the best lap of the place above the driver's, null at the
 *                            top. near=1..5: the places either side of the driver's, as `near`)
 *                            vehicle=all: every driver once, with their fastest lap in any car, each car on its revision
 *                            on one of the circuit's boards (`current`, worked out here; `physics` is not needed and
 *                            is ignored). version=: that board's base revision, its PHYSICS_VERSION plus 1000 for each
 *                            restart of the circuit's boards (lap-types.ts `boardChoices`: 7 for Physics V1 on a
 *                            circuit never restarted; any other is refused); absent, the board laps go on now.
 *                            damage=1: only laps driven with car damage on for the whole lap (a lap from before it
 *                            was kept, damage unknown, is not one)
 *   GET  /api/laps/<id>   -> the lap's LapRecording (its ghost), or 404
 *   POST /api/drivers/rename  { from, to, code?, driverKey }
 *                         -> { ok: true, moved } | { ok: false, error, taken? }
 *   POST /api/drivers/lookup  { driverKey, name? }
 *                         -> { ok: true, name: string | null, code: string | null, nameKey: string | null }
 *
 * One board per circuit, car and revision (lap-types.ts `lapPhysicsVersion`: the physics version, the circuit's own
 * restarts, the LC26's engine): every driver appears once, with their fastest lap and what it
 * was driven with (assists, realism, dry or wet). A driver keeps one stored lap per such class, so the board can be
 * narrowed ("no assists only") and still show everyone's best of that kind. A weekly challenge (`event`) has its own
 * board with the same rules. Laps go up on the board of the physics and the circuit as they are now only: older boards
 * are read, never written.
 *
 * Driver names are claimed with a driver key: a random secret the game keeps in the browser. The first upload under
 * a name stores the key's SHA-256 (so does a first finish in an open race, results.ts); later uploads under that name
 * (ignoring case and extra spaces) must bring the same key, or a key on the same player account as the name
 * (name-proof.ts; a name claimed by a key on an account joins it). A claim lapses after six months without an upload
 * or an open race under it, and the laps under it go with it; a name on an account never lapses. A driver who
 * changes their name takes their laps and race results with them (`renameDriver`), so a board never shows them twice.
 * Names that fail the name filter (src/lib/net/name-filter.ts) are refused on upload and on rename.
 */
import { ASSIST_PRESETS, boardChoices, currentBoardBase, isCurrentLapPhysics, MAX_LAP_REVISION, revisionOnBoard } from "../../src/lib/sim/lap-types";
import { SIM_REALISM_LEVELS, type SimRealism } from "../../src/lib/sim/sim-realism";
import { isVehicleModelId, VEHICLE_MODEL_IDS, type VehicleModelId } from "../../src/types/f1";
import { nameProblem } from "../../src/lib/net/name-filter";
import { isPermanentChallengeId } from "../../src/lib/net/weekly-challenge";
import { checkLap, TRACK_ID_RE, type CheckedLap } from "./lap-check";
import { invalidateAutoWeeklyAwards, invalidateAutoWeeklyAwardsForDriver, moveDriverAwards } from "./awards";
import { accountOfKey, KEY_USE_REFRESH_MS, keyProvesName, type KeyAccount, type NameOwner } from "./name-proof";
import { forgetSharedRows } from "./shared-answers";
import type { D1Database, D1Result, Env, R2Bucket } from "./types";

const MAX_BODY_BYTES = 2 * 1024 * 1024 + 4096;
/** A session on a new circuit sets a personal best every few laps, and each one is uploaded */
const MAX_POSTS_PER_HOUR = 30;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const CLAIM_LAPSES_MS = 183 * 24 * 3600 * 1000;
const DRIVER_KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
const LAP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EVENT_ID_RE = /^\d{4}-W\d{2}$/;
/** Any event id that may hold a board: a weekly ISO id, or a permanent trial (e.g. "middle-gear") */
export const isBoardEventId = (event: string): boolean => EVENT_ID_RE.test(event) || isPermanentChallengeId(event);
/** `vehicle` for the board of every car on a circuit */
export const ALL_CARS = "all";

/** Null when `rec` may go on `event`'s board right now, else why not */
export type EventRule = (rec: CheckedLap, event: string, nowMs: number) => string | null;

export interface BoardDeps {
  db: D1Database;
  ghosts: R2Bucket;
  eventRule: EventRule;
  now: () => number;
}

type Answer = { status: number; body: unknown };
const fail = (error: string, status = 400): Answer => ({ status, body: { ok: false, error } });

interface LapRow {
  id: string;
  track_id: string;
  vehicle: string;
  physics: number;
  assists: string;
  realism: string;
  surface: string;
  compound: string;
  /** What drove the lap; null on laps stored before it was kept */
  input: string | null;
  name_key: string;
  driver_name: string;
  driver_code: string;
  lap_time_ms: number;
  s1_ms: number;
  s2_ms: number;
  s3_ms: number;
  recorded_at: number;
  /** 1 when the lap's R2 JSON carries a car setup; absent/0 on older laps and pre-0009 schemas */
  has_setup?: number | null;
  /** Car damage on for the whole lap: 1, off at some point: 0; null (or absent before migration 0022) when not known */
  damage?: number | null;
}

/** Board row for the game: a lap without its samples */
const entryOf = (r: LapRow) => ({
  id: r.id,
  name: r.driver_name,
  code: r.driver_code,
  lapTimeMs: r.lap_time_ms,
  sectorTimesMs: [r.s1_ms, r.s2_ms, r.s3_ms],
  vehicle: r.vehicle,
  trackId: r.track_id,
  recordedAt: r.recorded_at,
  ...(r.has_setup ? { hasSetup: true } : {}),
  conditions: {
    assists: r.assists,
    realism: r.realism,
    surface: r.surface,
    compound: r.compound,
    physicsVersion: r.physics,
    ...(r.input ? { input: r.input } : {}),
    // Unknown (a lap sent before it was kept) says nothing: never "on"
    ...(r.damage === 1 ? { damage: true } : r.damage === 0 ? { damage: false } : {}),
  },
});

/** The `damage` column for a lap's conditions: 1 on for the whole lap, 0 off at some point, null when not said */
export const damageColumn = (c: { damage?: boolean }): 0 | 1 | null => (c.damage === true ? 1 : c.damage === false ? 0 : null);

/** A database without migration 0022 (a rolling deploy): no `damage` column yet */
const missingDamageColumn = (err: unknown): boolean => /no such column: damage|has no column named damage/i.test(String(err));

/**
 * The claim key of a driver name: outer spaces off, runs of whitespace as one space, lower case. The same rule as the
 * Supabase board this one replaced, so the claims carried over from it (scripts/online/migrate-supabase-board.ts) keep matching.
 */
export function driverNameKey(name: string): string {
  return name.replace(/^ +| +$/g, "").replace(/[ \t\n\r\f\v]+/g, " ").toLowerCase();
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const ghostKey = (id: string) => `laps/${id}.json`;

/** Removes rows and their ghosts; when `refreshAutoAwards` is set (admin deletion), invalidates affected archived weekly podiums */
export async function deleteLaps(
  deps: { db: D1Database; ghosts?: R2Bucket },
  ids: string[],
  opts: { refreshAutoAwards?: boolean } = {},
): Promise<number> {
  let deleted = 0;
  const affected: { event: string; physics: number; nameKey: string }[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const marks = chunk.map(() => "?").join(",");
    if (opts.refreshAutoAwards) {
      const rows = await deps.db
        .prepare(`SELECT DISTINCT event, physics, name_key FROM laps WHERE event != '' AND id IN (${marks})`)
        .bind(...chunk)
        .all<{ event: string; physics: number; name_key: string }>();
      for (const r of rows.results) affected.push({ event: r.event, physics: r.physics, nameKey: r.name_key });
    }
    const done = await deps.db.prepare(`DELETE FROM laps WHERE id IN (${marks})`).bind(...chunk).run();
    deleted += done.meta?.changes ?? 0;
    if (deps.ghosts) await deps.ghosts.delete(chunk.map(ghostKey));
  }
  if (opts.refreshAutoAwards && affected.length > 0) {
    await invalidateAutoWeeklyAwards(deps.db, affected);
  }
  // The shared records and podiums may hold a lap taken off by hand
  if (opts.refreshAutoAwards && deleted > 0) await forgetSharedRows(deps.db);
  return deleted;
}

/** Removes every lap (and ghost) belonging to a driver and refreshes any affected archived weekly podiums */
export async function deleteDriverLaps(deps: { db: D1Database; ghosts?: R2Bucket }, rawName: string): Promise<number> {
  const nameKey = driverNameKey(rawName);
  if (!nameKey) return 0;
  const rows = await deps.db.prepare("SELECT id FROM laps WHERE name_key = ?").bind(nameKey).all<{ id: string }>();
  const deleted = await deleteLaps(deps, rows.results.map((r) => r.id), { refreshAutoAwards: true });
  await invalidateAutoWeeklyAwardsForDriver(deps.db, nameKey);
  return deleted;
}

/**
 * Whether a driver is barred from the boards (admin.ts `adminBanDriver`, migration 0012): their driver key, a name or
 * their account. False on a database without the table, so the boards keep working before the migration
 */
export async function isBanned(db: D1Database, keyHash: string, nameKeys: readonly string[], accountId?: string | null): Promise<boolean> {
  try {
    const names = nameKeys.filter(Boolean);
    const row = await db
      .prepare(
        `SELECT 1 AS hit FROM driver_bans WHERE key_hash = ?${names.map(() => " OR name_key = ?").join("")}${accountId ? " OR account_id = ?" : ""} LIMIT 1`
      )
      .bind(keyHash, ...names, ...(accountId ? [accountId] : []))
      .first<{ hit: number }>();
    return row !== null;
  } catch {
    return false;
  }
}

/**
 * The boards' order kept per driver (migration 0017: board_best / board_counts for all-realisms and event boards;
 * migration 0021: board_best_realism / board_counts_realism for per-realism open boards, kept by triggers on `laps`):
 * a board read takes its rows from it instead of ranking every lap on the board. Before the migration, and on any
 * error, the laps are ranked as before, with the same answer.
 */
/** The rows before `me` in the board's order (the time first, so the index takes the range) */
const KEPT_BEFORE_ME = "b.lap_time_ms <= me.t AND (b.lap_time_ms, b.created_at, b.lap_id) < (me.t, me.c, me.i)";

export function missingKeptOrder(err: unknown): boolean {
  return /no such table: board_(best|counts)(_realism)?/i.test(err instanceof Error ? err.message : String(err));
}

async function keptPlaceOf(
  db: D1Database,
  board: [string, string, number, string],
  nameKey: string,
  lapTimeMs: number,
  realism?: SimRealism,
): Promise<{ rank: number; total: number }> {
  const bestTable = realism ? "board_best_realism" : "board_best";
  const countTable = realism ? "board_counts_realism" : "board_counts";
  const cond = realism
    ? "track_id = ? AND vehicle = ? AND physics = ? AND event = ? AND realism = ?"
    : "track_id = ? AND vehicle = ? AND physics = ? AND event = ?";
  const key = realism ? [...board, realism] : board;
  const [ahead, counted] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${bestTable} WHERE ${cond} AND lap_time_ms < ` +
          `COALESCE((SELECT lap_time_ms FROM ${bestTable} WHERE ${cond} AND name_key = ?), ?)`,
      )
      .bind(...key, ...key, nameKey, lapTimeMs),
    db.prepare(`SELECT drivers FROM ${countTable} WHERE ${cond}`).bind(...key),
  ]);
  return {
    rank: 1 + ((ahead.results[0] as { n: number } | undefined)?.n ?? 0),
    total: (counted.results[0] as { drivers: number } | undefined)?.drivers ?? 0,
  };
}

/**
 * A driver's place on a board (within `realism` when given, else any class) and the board's size; `lapTimeMs`
 * stands for their best when they have no lap there. `board`: circuit, car, revision, event
 */
export async function boardPlace(
  db: D1Database,
  board: [string, string, number, string],
  nameKey: string,
  lapTimeMs: number,
  realism?: SimRealism,
): Promise<{ rank: number; total: number }> {
  try {
    return await keptPlaceOf(db, board, nameKey, lapTimeMs, realism);
  } catch (err) {
    if (!missingKeptOrder(err)) console.error("board place from the kept order", err instanceof Error ? err.message : "error");
  }
  const cond = realism
    ? "track_id = ? AND vehicle = ? AND physics = ? AND event = ? AND realism = ?"
    : "track_id = ? AND vehicle = ? AND physics = ? AND event = ?";
  const key = realism ? [...board, realism] : board;
  const best = db.prepare(`SELECT MIN(lap_time_ms) AS best FROM laps WHERE ${cond} AND name_key = ?`).bind(...key, nameKey);
  const [mine, drivers] = await db.batch([
    best,
    db.prepare(`SELECT name_key, MIN(lap_time_ms) AS best FROM laps WHERE ${cond} GROUP BY name_key`).bind(...key),
  ]);
  const myBest = (mine.results[0] as { best: number | null } | undefined)?.best ?? lapTimeMs;
  const all = drivers.results as { best: number }[];
  return { rank: 1 + all.filter((d) => d.best < myBest).length, total: all.length };
}

/** This driver's place on a board after their lap went up, and the board's size */
const placeOf = (deps: BoardDeps, rec: CheckedLap, event: string, nameKey: string, realism?: SimRealism) =>
  boardPlace(deps.db, [rec.trackId, rec.vehicle, rec.conditions.physicsVersion, event], nameKey, rec.lapTimeMs, realism);

/** A driver's row of one class on one board (one at most: index laps_driver_class), after the circuit, car, revision and event */
const LAP_CLASS_WHERE = "track_id = ? AND vehicle = ? AND physics = ? AND event = ? AND assists = ? AND realism = ? AND surface = ? AND name_key = ?";

/**
 * Stores `rec` as this driver's lap of its class on one board, unless they already have one as fast there. Two uploads
 * of the same driver's at once (a queue of laps going up again while a new best is sent) both pass the first look; the
 * write itself keeps the faster, so neither fails on the class's one row and the slower never replaces the faster
 */
async function storeLap(deps: BoardDeps, rec: CheckedLap, event: string, nameKey: string): Promise<boolean> {
  const c = rec.conditions;
  const cls = [rec.trackId, rec.vehicle, c.physicsVersion, event, c.assists, c.realism, c.surface, nameKey];
  // Not faster than the lap there: no ghost to write
  const prev = await deps.db.prepare(`SELECT lap_time_ms FROM laps WHERE ${LAP_CLASS_WHERE}`).bind(...cls).first<{ lap_time_ms: number }>();
  if (prev && prev.lap_time_ms <= rec.lapTimeMs) return false;

  const id = crypto.randomUUID();
  // The ghost (and optional sanitized setup) before the row that points at it
  await deps.ghosts.put(ghostKey(id), JSON.stringify(rec), { httpMetadata: { contentType: "application/json" } });
  const baseValues = [
    id,
    rec.trackId,
    rec.vehicle,
    c.physicsVersion,
    event,
    c.assists,
    c.realism,
    c.surface,
    c.compound,
    c.input ?? null,
    nameKey,
    rec.driverName,
    rec.driverCode,
    rec.lapTimeMs,
    rec.sectorTimesMs[0],
    rec.sectorTimesMs[1],
    rec.sectorTimesMs[2],
    rec.recordedAt,
    deps.now(),
  ];
  const columns =
    "id, track_id, vehicle, physics, event, assists, realism, surface, compound, input, name_key, driver_name, driver_code, lap_time_ms, s1_ms, s2_ms, s3_ms, recorded_at, created_at";
  /**
   * One transaction: the driver's slower lap of the class goes, then this one goes in only if no lap as fast is left
   * (one sent at the same moment may have gone in since the look above). The ids of the lap it replaced, and whether it
   * went in
   */
  const runInsert = async (withSetup: boolean, withDamage: boolean): Promise<{ replaced: string[]; stored: boolean }> => {
    const values = [...baseValues, ...(withSetup ? [rec.setup ? 1 : 0] : []), ...(withDamage ? [damageColumn(c)] : [])];
    const [gone, added] = await deps.db.batch([
      deps.db.prepare(`DELETE FROM laps WHERE ${LAP_CLASS_WHERE} AND lap_time_ms > ? RETURNING id`).bind(...cls, rec.lapTimeMs),
      deps.db
        .prepare(
          `INSERT INTO laps (${columns}${withSetup ? ", has_setup" : ""}${withDamage ? ", damage" : ""}) SELECT ${values.map(() => "?").join(", ")} ` +
            `WHERE NOT EXISTS (SELECT 1 FROM laps WHERE ${LAP_CLASS_WHERE}) RETURNING id`,
        )
        .bind(...values, ...cls),
    ]);
    return { replaced: (gone.results as { id: string }[]).map((r) => r.id), stored: added.results.length > 0 };
  };
  let written: { replaced: string[]; stored: boolean };
  // Rolling-deploy compatibility: a schema without `has_setup` (pre-0009) or `damage` (pre-0022) takes the lap without them
  let withSetup = true;
  let withDamage = true;
  for (;;) {
    try {
      written = await runInsert(withSetup, withDamage);
      break;
    } catch (err) {
      if (withDamage && missingDamageColumn(err)) withDamage = false;
      else if (withSetup && String(err).includes("has_setup")) withSetup = false;
      else throw err;
    }
  }
  // The ghost of the lap that is no longer on the board: the one it replaced, or its own when a faster one beat it there
  const stale = written.stored ? written.replaced : [id];
  if (stale.length > 0) await deps.ghosts.delete(stale.map(ghostKey));
  return written.stored;
}

/** Counts one upload or rename from the request's address this hour (hashed); true once past the hourly limit */
async function overPostLimit(deps: BoardDeps, request: Request, nowMs: number): Promise<boolean> {
  const hour = Math.floor(nowMs / 3_600_000);
  const client = await sha256Hex(request.headers.get("CF-Connecting-IP") ?? "unknown");
  const used = await deps.db
    .prepare("INSERT INTO lap_posts (client_hash, hour, count) VALUES (?, ?, 1) ON CONFLICT (client_hash, hour) DO UPDATE SET count = count + 1 RETURNING count")
    .bind(client, hour)
    .first<{ count: number }>();
  return (used?.count ?? 1) > MAX_POSTS_PER_HOUR;
}

/** Removes expired hourly upload counters (run on the Worker's hourly cron instead of scanning `lap_posts` on every upload) */
export async function pruneLapPosts(db: D1Database, nowMs = Date.now()): Promise<number> {
  const hour = Math.floor(nowMs / 3_600_000);
  const done = await db.prepare("DELETE FROM lap_posts WHERE hour < ?").bind(hour - 1).run();
  return Number(done.meta?.changes ?? 0);
}

/**
 * Puts `nameKey` under this driver key: false when another key holds it and this key isn't on the name's account. A
 * fresh claim starts clean (laps a lapsed owner left under the name go) and joins the key's account, if it has one.
 * A name on an account never lapses. `account` is the key's (name-proof.ts accountOfKey): undefined on a database
 * without accounts, where everything runs as it did before them. Uploads and open race results (results.ts) claim
 * through here; the caller checks the name filter and driver_bans first.
 */
export async function claimName(
  deps: { db: D1Database; ghosts?: R2Bucket },
  nameKey: string,
  keyHash: string,
  account: KeyAccount | null | undefined,
  nowMs: number,
): Promise<boolean> {
  const accounts = account !== undefined;
  const accountId = account?.accountId ?? null;
  await deps.db
    .prepare(`DELETE FROM drivers WHERE name_key = ? AND last_seen < ?${accounts ? " AND account_id IS NULL" : ""}`)
    .bind(nameKey, nowMs - CLAIM_LAPSES_MS)
    .run();
  const claim = accounts
    ? await deps.db
        .prepare("INSERT INTO drivers (name_key, key_hash, claimed_at, last_seen, account_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (name_key) DO NOTHING")
        .bind(nameKey, keyHash, nowMs, nowMs, accountId)
        .run()
    : await deps.db
        .prepare("INSERT INTO drivers (name_key, key_hash, claimed_at, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT (name_key) DO NOTHING")
        .bind(nameKey, keyHash, nowMs, nowMs)
        .run();
  const owner = await deps.db
    .prepare(`SELECT key_hash${accounts ? ", account_id" : ""} FROM drivers WHERE name_key = ?`)
    .bind(nameKey)
    .first<NameOwner>();
  if (!keyProvesName(owner, keyHash, accountId)) return false;
  if (claim.meta.changes === 1) {
    const left = await deps.db.prepare("SELECT id FROM laps WHERE name_key = ?").bind(nameKey).all<{ id: string }>();
    await deleteLaps(deps, left.results.map((r) => r.id));
  } else if (accountId) {
    // A name its own key still holds outside the account (claimed before the key joined) joins it now
    await deps.db.prepare("UPDATE drivers SET last_seen = ?, account_id = COALESCE(account_id, ?) WHERE name_key = ?").bind(nowMs, accountId, nameKey).run();
  } else {
    await deps.db.prepare("UPDATE drivers SET last_seen = ? WHERE name_key = ?").bind(nowMs, nameKey).run();
  }
  // The account page shows when each of its keys last posted; written at most once an hour
  if (account && (account.lastUsedAt === null || nowMs - account.lastUsedAt >= KEY_USE_REFRESH_MS)) {
    await deps.db.prepare("UPDATE account_keys SET last_used_at = ? WHERE key_hash = ?").bind(nowMs, keyHash).run();
    account.lastUsedAt = nowMs;
  }
  return true;
}

/** The answer to a barred driver's upload or rename (`isBanned`) */
export const BANNED = "This driver can't post to the online boards";
const NAME_TAKEN = "This name is taken. Sign in to the account that holds it, import your driver key under Lap Times, or race under another name";
/**
 * A lap driven on an older physics version, or before its circuit's boards started again (a tab left open from before
 * the update): its board is read only now
 */
export const OLDER_PHYSICS = "This lap is from an older version of the physics or the circuit. Reload the game to drive on the new one";

/**
 * What a refused upload said about itself, as sent (unchecked, capped): enough to match a player's report to it by
 * circuit, car and lap time. No name: a refused one was never public
 */
interface LapSeen {
  track?: string;
  vehicle?: string;
  lapTimeMs?: number;
}

/**
 * Takes an uploaded lap (POST /api/laps). A refusal goes to the Workers Logs with its reason and the lap it was about,
 * so a "my lap isn't on the board" report can be answered; a faster lap already on the board is no refusal
 */
export async function submitLap(deps: BoardDeps, request: Request): Promise<Answer> {
  const seen: LapSeen = {};
  const answer = await takeLap(deps, request, seen);
  const body = answer.body as { error?: unknown; notFaster?: unknown };
  if (answer.status >= 400 && body.notFaster !== true) {
    console.warn(JSON.stringify({ event: "lap_refused", status: answer.status, error: body.error, ...seen }));
  }
  return answer;
}

async function takeLap(deps: BoardDeps, request: Request, seen: LapSeen): Promise<Answer> {
  const nowMs = deps.now();
  if (await overPostLimit(deps, request, nowMs)) return fail("Too many uploads, try again later", 429);

  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) return fail("Recording is larger than 2 MB", 413);
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MAX_BODY_BYTES) return fail("Recording is larger than 2 MB", 413);
  let body: { rec?: unknown; driverKey?: unknown; event?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    return fail("Body is not valid JSON");
  }
  if (typeof body !== "object" || body === null) return fail("Body is not valid JSON");
  if (typeof body.rec === "object" && body.rec !== null) {
    const raw = body.rec as Record<string, unknown>;
    if (typeof raw.trackId === "string") seen.track = raw.trackId.slice(0, 64);
    if (typeof raw.vehicle === "string") seen.vehicle = raw.vehicle.slice(0, 32);
    if (typeof raw.lapTimeMs === "number") seen.lapTimeMs = raw.lapTimeMs;
  }

  const checked = checkLap(body.rec);
  if (!checked.ok) return fail(checked.error);
  const rec = checked.rec;
  const badName = nameProblem(rec.driverName);
  if (badName) return fail(badName);
  if (!isCurrentLapPhysics(rec.vehicle, rec.conditions.physicsVersion, rec.trackId)) return fail(OLDER_PHYSICS, 409);
  // A lap sent for a challenge it doesn't fit (the week turned, a clock is off) still counts on the open board
  let event = "";
  let eventError: string | null = null;
  if (body.event !== undefined && body.event !== "") {
    if (typeof body.event !== "string" || !isBoardEventId(body.event)) eventError = "Unknown event";
    else eventError = deps.eventRule(rec, body.event, nowMs);
    if (eventError === null) event = body.event as string;
  }

  // The name must be free, lapsed, or claimed with this driver key
  if (typeof body.driverKey !== "string" || !DRIVER_KEY_RE.test(body.driverKey)) {
    return fail("Missing driver key. Reload the game and try again");
  }
  const keyHash = await sha256Hex(body.driverKey);
  const nameKey = driverNameKey(rec.driverName);
  const account = await accountOfKey(deps.db, keyHash);
  if (await isBanned(deps.db, keyHash, [nameKey], account?.accountId)) return fail(BANNED, 403);
  if (!(await claimName(deps, nameKey, keyHash, account, nowMs))) return { status: 409, body: { ok: false, error: NAME_TAKEN, taken: true } };

  // A challenge lap also counts on the open board
  const onOpen = await storeLap(deps, rec, "", nameKey);
  const onEvent = event ? await storeLap(deps, rec, event, nameKey) : false;
  if (!onOpen && !onEvent) {
    if (eventError) return fail(eventError, 409);
    // The board has this driver's faster lap already: the game posts a new best by itself and keeps quiet about this
    return { status: 409, body: { ok: false, error: "Not faster than your best lap", notFaster: true } };
  }

  // On open boards, rank the driver within their own realism leaderboard (full / standard / casual).
  const place = await placeOf(deps, rec, "", nameKey, rec.conditions.realism);
  const answer: Record<string, unknown> = { ok: true, rank: place.rank, total: place.total };
  if (eventError) answer.eventError = eventError;
  if (event) {
    const eventPlace = await placeOf(deps, rec, event, nameKey);
    answer.eventRank = eventPlace.rank;
    answer.eventTotal = eventPlace.total;
  }
  return { status: 200, body: answer };
}

/**
 * The revision each car's laps are ranked under on the board of base revision `base` (lap-types.ts `BoardChoice`; the
 * board laps go on now is `currentBoardBase(track)`), as this build ships it: the revision `revisionOnBoard` gives a
 * car without a browser's own choice of engine (the LC26's older engine is kept in the browser, so the Worker always
 * reads the engine it ships on). The all-cars board takes every car at its own revision.
 */
export function currentPhysicsByCar(base: number): Record<VehicleModelId, number> {
  return Object.fromEntries(VEHICLE_MODEL_IDS.map((v) => [v, revisionOnBoard(base, v)])) as Record<VehicleModelId, number>;
}

/** A car id or revision as it may stand in SQL text: the build's own ids and whole numbers, never a request's */
const SQL_CAR_ID_RE = /^[a-z0-9_-]+$/;

/**
 * The rows of every car at its revision on the board of base revision `base` on a circuit: a WHERE clause and its
 * binds (after the circuit and event).
 *
 * The cars and revisions are written into the SQL, not bound: they come from this build's car list, and D1 refuses a
 * statement with more than 100 bound values. Bound, 30 cars took 90, so a driver's place on the all-cars board (the
 * clause twice) failed every time ("too many SQL variables", Dec 2026). `physics IN (...)` lets the board order's index
 * seek each car's revision instead of reading every revision, event and realism of each car on the circuit; the
 * CASE keeps each car to its own revision.
 */
export function currentPhysicsWhere(base: number): { sql: string; binds: unknown[] } {
  const current = Object.entries(currentPhysicsByCar(base));
  for (const [v, p] of current) {
    if (!SQL_CAR_ID_RE.test(v) || !Number.isInteger(p)) throw new Error(`car id not fit for SQL: ${v}`);
  }
  const revisions = [...new Set(current.map(([, p]) => p))].sort((a, b) => a - b);
  return {
    sql:
      `vehicle IN (${current.map(([v]) => `'${v}'`).join(", ")}) AND physics IN (${revisions.join(", ")}) ` +
      `AND physics = CASE vehicle ${current.map(([v, p]) => `WHEN '${v}' THEN ${p}`).join(" ")} END`,
    binds: [],
  };
}

/** The order of a board, the same everywhere a place is worked out: time, then who set it first, then the row */
const BOARD_ORDER = "lap_time_ms, created_at, id";
/** Rows a listing may skip: far past any board this game will have */
const MAX_OFFSET = 1_000_000;
/** Places listed either side of the driver's own (`near`) */
const MAX_NEAR = 5;

/**
 * The board of a circuit an all-cars read asks for (`version`, by its base revision): the one laps go on now when
 * absent, null for one the circuit never had
 */
export function askedBoardBase(q: URLSearchParams, track: string): number | null {
  const raw = q.get("version");
  if (raw === null || raw === "") return currentBoardBase(track);
  const base = Number(raw);
  return Number.isInteger(base) && boardChoices(track).some((c) => c.base === base) ? base : null;
}

/**
 * One car's board (no assists/surface narrowing) from the order kept per driver: the same answer as ranking the laps
 * (the rest of `listLaps`), read from the board's own rows. When `realism` is given (all open boards by default, plus
 * explicit casual/standard/full), reads `board_best_realism` / `board_counts_realism` (migration 0021); otherwise reads
 * `board_best` / `board_counts` (migration 0017). A page reads its places; a driver's place reads the places ahead of
 * theirs; the size and the car's revisions are counted as laps change.
 */
async function keptBoard(
  db: D1Database,
  board: [string, string, number, string],
  opts: { limit: number; offset: number; near: number; nameKey: string; realism?: SimRealism },
): Promise<Record<string, unknown>> {
  const [track, vehicle, , event] = board;
  const { realism } = opts;
  const bestTable = realism ? "board_best_realism" : "board_best";
  const countTable = realism ? "board_counts_realism" : "board_counts";
  const boardCond = realism
    ? "b.track_id = ? AND b.vehicle = ? AND b.physics = ? AND b.event = ? AND b.realism = ?"
    : "b.track_id = ? AND b.vehicle = ? AND b.physics = ? AND b.event = ?";
  const plainCond = realism
    ? "track_id = ? AND vehicle = ? AND physics = ? AND event = ? AND realism = ?"
    : "track_id = ? AND vehicle = ? AND physics = ? AND event = ?";
  const meSub = `(SELECT lap_time_ms AS t, created_at AS c, lap_id AS i FROM ${bestTable} WHERE ${plainCond} AND name_key = ?)`;
  const key = realism ? [...board, realism] : board;
  const rowsIn = (order: string) => `SELECT l.* FROM ${order} JOIN laps l ON l.id = b.lap_id`;
  const statements = [
    db.prepare(`${rowsIn(`${bestTable} b`)} WHERE ${boardCond} ORDER BY b.lap_time_ms, b.created_at, b.lap_id LIMIT ? OFFSET ?`).bind(...key, opts.limit, opts.offset),
    db.prepare(`SELECT drivers FROM ${countTable} WHERE ${plainCond}`).bind(...key),
    // The revisions this car has laps under, newest first (across all classes, matching the fallback query)
    // `+drivers` keeps the planner on the primary key: on `drivers > ?` it took board_counts_event (migration 0023) and
    // read every board of the event, ~860 rows, for the two or three of this car (Dec 2026)
    db.prepare("SELECT physics FROM board_counts WHERE track_id = ? AND vehicle = ? AND event = ? AND +drivers > 0 ORDER BY physics DESC").bind(track, vehicle, event),
  ];
  const { nameKey, near } = opts;
  if (nameKey) {
    statements.push(
      db.prepare(`${rowsIn(`${bestTable} b`)} WHERE ${boardCond} AND b.name_key = ?`).bind(...key, nameKey),
      // The places before the driver's, the drivers faster than them (a tie on time shares a rank) and the slowest of
      // those: the place just above
      db
        .prepare(
          `SELECT COUNT(*) AS before, COALESCE(SUM(b.lap_time_ms < me.t), 0) AS ahead, MAX(CASE WHEN b.lap_time_ms < me.t THEN b.lap_time_ms END) AS above ` +
            `FROM ${meSub} me JOIN ${bestTable} b ON ${boardCond} AND ${KEPT_BEFORE_ME}`,
        )
        .bind(...key, nameKey, ...key),
    );
    if (near > 0) {
      statements.push(
        // The places either side of the driver's: those before, nearest first, then theirs and those after
        db
          .prepare(
            `${rowsIn(`${meSub} me JOIN ${bestTable} b ON ${boardCond} AND ${KEPT_BEFORE_ME}`)} ORDER BY b.lap_time_ms DESC, b.created_at DESC, b.lap_id DESC LIMIT ?`,
          )
          .bind(...key, nameKey, ...key, near),
        db
          .prepare(
            `${rowsIn(`${meSub} me JOIN ${bestTable} b ON ${boardCond} AND b.lap_time_ms >= me.t AND (b.lap_time_ms, b.created_at, b.lap_id) >= (me.t, me.c, me.i)`)} ` +
              "ORDER BY b.lap_time_ms, b.created_at, b.lap_id LIMIT ?",
          )
          .bind(...key, nameKey, ...key, near + 1),
      );
    }
  }
  const results = await db.batch(statements);
  const mine = nameKey ? (results[3].results[0] as unknown as LapRow | undefined) : undefined;
  const place = nameKey ? (results[4].results[0] as { before: number; ahead: number; above: number | null } | undefined) : undefined;
  const body: Record<string, unknown> = {
    laps: (results[0].results as unknown as LapRow[]).map(entryOf),
    offset: opts.offset,
    total: (results[1].results[0] as { drivers: number } | undefined)?.drivers ?? 0,
    physics: (results[2].results as { physics: number }[]).map((r) => r.physics),
    me: mine ? { rank: 1 + (place?.ahead ?? 0), pos: 1 + (place?.before ?? 0), lap: entryOf(mine), aboveMs: place?.above ?? null } : null,
  };
  if (near > 0 && mine) {
    const before = (results[5].results as unknown as LapRow[]).slice().reverse();
    const from = (results[6].results as unknown as LapRow[]);
    body.near = { pos: 1 + (place?.before ?? 0) - before.length, laps: [...before, ...from].map(entryOf) };
  }
  return body;
}

/**
 * All-cars board (no assists/surface/damage narrowing) from the kept per-driver board order (`board_best_realism` when
 * `realism` is set, else `board_best`): reads one best row per (car, driver) instead of every assists/surface row in
 * `laps`, and joins full `laps` rows only for the final page, `me`, and `near` rows.
 */
async function keptAllCarsBoard(
  db: D1Database,
  track: string,
  event: string,
  version: number,
  opts: { limit: number; offset: number; near: number; nameKey: string; realism?: SimRealism },
): Promise<Record<string, unknown>> {
  const { realism, nameKey, near } = opts;
  const bestTable = realism ? "board_best_realism" : "board_best";
  const current = currentPhysicsWhere(version);
  const where = `track_id = ? AND event = ?${realism ? " AND realism = ?" : ""} AND ${current.sql}`;
  const binds: unknown[] = [track, event, ...(realism ? [realism] : []), ...current.binds];
  const order = "lap_time_ms, created_at, lap_id";
  const best = `SELECT lap_id, name_key, lap_time_ms, created_at, ROW_NUMBER() OVER (PARTITION BY name_key ORDER BY ${order}) AS rn FROM ${bestTable} WHERE ${where}`;
  const statements = [
    db
      // The page is cut before its laps are joined: joined first, every driver's lap row was read for one page
      .prepare(`SELECT l.* FROM (SELECT lap_id, lap_time_ms, created_at FROM (${best}) WHERE rn = 1 ORDER BY ${order} LIMIT ? OFFSET ?) b JOIN laps l ON l.id = b.lap_id ORDER BY b.lap_time_ms, b.created_at, b.lap_id`)
      .bind(...binds, opts.limit, opts.offset),
    db.prepare(`SELECT COUNT(DISTINCT name_key) AS total FROM ${bestTable} WHERE ${where}`).bind(...binds),
  ];
  if (nameKey) {
    const meSub = `(SELECT lap_time_ms AS t, created_at AS c, lap_id AS i FROM ${bestTable} WHERE ${where} AND name_key = ? ORDER BY ${order} LIMIT 1)`;
    statements.push(
      db.prepare(`SELECT l.* FROM (SELECT lap_id FROM ${bestTable} WHERE ${where} AND name_key = ? ORDER BY ${order} LIMIT 1) b JOIN laps l ON l.id = b.lap_id`).bind(...binds, nameKey),
      // A driver is ahead when any of their rows is (their best is then ahead too), so the place counts the drivers
      // among the rows ahead, read from the board order's index, instead of ranking every driver on the circuit
      db
        .prepare(
          `WITH me AS ${meSub} SELECT ` +
            `(SELECT COUNT(DISTINCT b.name_key) FROM ${bestTable} b WHERE ${where} AND b.lap_time_ms < me.t) AS ahead, ` +
            `(SELECT MAX(t) FROM (SELECT MIN(b.lap_time_ms) AS t FROM ${bestTable} b WHERE ${where} AND b.lap_time_ms < me.t GROUP BY b.name_key)) AS above, ` +
            `(SELECT COUNT(DISTINCT b.name_key) FROM ${bestTable} b WHERE ${where} AND b.lap_time_ms <= me.t AND (b.lap_time_ms, b.created_at, b.lap_id) < (me.t, me.c, me.i)) AS before ` +
            "FROM me",
        )
        .bind(...binds, nameKey, ...binds, ...binds, ...binds),
    );
    if (near > 0) {
      const ordered = `SELECT lap_id, name_key, ROW_NUMBER() OVER (ORDER BY ${order}) AS pos FROM (${best}) WHERE rn = 1`;
      statements.push(
        db
          .prepare(`WITH o AS (${ordered}), me AS (SELECT pos FROM o WHERE name_key = ?) SELECT l.*, o.pos FROM o JOIN laps l ON l.id = o.lap_id JOIN me ON o.pos BETWEEN me.pos - ? AND me.pos + ? ORDER BY o.pos`)
          .bind(...binds, nameKey, near, near),
      );
    }
  }
  const results = await db.batch(statements);
  const mine = nameKey ? (results[2].results[0] as unknown as LapRow | undefined) : undefined;
  const place = nameKey ? (results[3].results[0] as { ahead: number; above: number | null; before: number } | undefined) : undefined;
  const around = nameKey && near > 0 ? (results[4].results as unknown as (LapRow & { pos: number })[]) : [];
  const body: Record<string, unknown> = {
    laps: (results[0].results as unknown as LapRow[]).map(entryOf),
    offset: opts.offset,
    total: (results[1].results[0] as { total: number } | undefined)?.total ?? 0,
    physics: [],
    me: mine ? { rank: 1 + (place?.ahead ?? 0), pos: 1 + (place?.before ?? 0), lap: entryOf(mine), aboveMs: place?.above ?? null } : null,
    current: currentPhysicsByCar(version),
  };
  if (near > 0 && mine && around.length > 0) body.near = { pos: around[0].pos, laps: around.map(entryOf) };
  return body;
}

export async function listLaps(deps: BoardDeps, url: URL): Promise<Answer> {
  const q = url.searchParams;
  const track = q.get("track") ?? "";
  const vehicle = q.get("vehicle") ?? "";
  const allCars = vehicle === ALL_CARS;
  const physics = Number(q.get("physics"));
  const event = q.get("event") ?? "";
  if (!TRACK_ID_RE.test(track) || (!allCars && (!isVehicleModelId(vehicle) || !Number.isInteger(physics) || physics < 1 || physics > MAX_LAP_REVISION))) {
    return fail("track, vehicle and physics are required");
  }
  if (event !== "" && !isBoardEventId(event)) return fail("Unknown event");
  const version = allCars ? askedBoardBase(q, track) : currentBoardBase(track);
  if (version === null) return fail("Unknown physics version");
  const limitRaw = Number(q.get("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(MAX_LIMIT, Math.floor(limitRaw)) : DEFAULT_LIMIT;
  const offsetRaw = Number(q.get("offset"));
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.min(MAX_OFFSET, Math.floor(offsetRaw)) : 0;
  const nearRaw = Number(q.get("near"));
  const near = Number.isFinite(nearRaw) && nearRaw > 0 ? Math.min(MAX_NEAR, Math.floor(nearRaw)) : 0;

  // One car on one revision, or every car on its revision under one physics version; narrowing to a class takes only
  // known values. Open boards default to `full` realism so `casual` and `standard` keep their own separate boards;
  // explicit `realism=all` combines all realisms. Event boards lock realism by rule so they stay unfiltered by default.
  let where: string;
  const binds: unknown[] = [];
  if (allCars) {
    const current = currentPhysicsWhere(version);
    where = `track_id = ? AND event = ? AND ${current.sql}`;
    binds.push(track, event, ...current.binds);
  } else {
    where = "track_id = ? AND vehicle = ? AND physics = ? AND event = ?";
    binds.push(track, vehicle, physics, event);
  }
  let narrowedOther = false;
  const narrow = (column: "assists" | "surface", allowed: readonly string[]) => {
    const value = q.get(column);
    if (value === null || value === "") return;
    if (!allowed.includes(value)) throw new Error(column);
    where += ` AND ${column} = ?`;
    binds.push(value);
    narrowedOther = true;
  };
  let realismFilter: SimRealism | undefined;
  const rawRealism = q.get("realism");
  if (rawRealism === null || rawRealism === "") {
    if (event === "") realismFilter = "full";
  } else if (rawRealism === "all") {
    realismFilter = undefined;
  } else if ((SIM_REALISM_LEVELS as readonly string[]).includes(rawRealism)) {
    realismFilter = rawRealism as SimRealism;
  } else {
    return fail("Unknown filter value");
  }
  try {
    narrow("assists", ASSIST_PRESETS);
    narrow("surface", ["dry", "wet"]);
  } catch {
    return fail("Unknown filter value");
  }
  // Damage on for the whole lap only (migration 0022): ranked from the laps, as the other narrowings are, so each driver
  // shows with their fastest lap of that kind still stored
  const rawDamage = q.get("damage");
  const damageOnly = rawDamage === "1";
  if (rawDamage !== null && rawDamage !== "" && !damageOnly) return fail("Unknown filter value");
  if (damageOnly) {
    where += " AND damage = 1";
    narrowedOther = true;
  }
  if (realismFilter !== undefined) {
    where += " AND realism = ?";
    binds.push(realismFilter);
  }
  const name = q.get("name");
  const nameKey = name && name.length <= 64 ? driverNameKey(name) : "";

  // One car's board (full/standard/casual via migration 0021, or all-realisms/event via migration 0017)
  if (!allCars && !narrowedOther) {
    try {
      const body = await keptBoard(deps.db, [track, vehicle, physics, event], { limit, offset, near, nameKey, realism: realismFilter });
      return { status: 200, body };
    } catch (err) {
      if (!missingKeptOrder(err)) console.error("board from the kept order", err instanceof Error ? err.message : "error");
    }
  }
  // All-cars board without assists/surface/damage narrowing: read from board_best(_realism) instead of raw laps
  if (allCars && !narrowedOther) {
    try {
      const body = await keptAllCarsBoard(deps.db, track, event, version, { limit, offset, near, nameKey, realism: realismFilter });
      return { status: 200, body };
    } catch (err) {
      if (!missingKeptOrder(err)) console.error("all-cars board from the kept order", err instanceof Error ? err.message : "error");
    }
  }

  // Each driver's fastest row; `pos` is their place in the board's order (a tie on time goes to the earlier lap)
  const best = `SELECT *, ROW_NUMBER() OVER (PARTITION BY name_key ORDER BY ${BOARD_ORDER}) AS rn FROM laps WHERE ${where}`;
  const ordered = `SELECT *, ROW_NUMBER() OVER (ORDER BY ${BOARD_ORDER}) AS pos FROM (${best}) WHERE rn = 1`;
  const statements = [
    deps.db.prepare(`SELECT * FROM (${best}) WHERE rn = 1 ORDER BY ${BOARD_ORDER} LIMIT ? OFFSET ?`).bind(...binds, limit, offset),
    deps.db.prepare(`SELECT COUNT(DISTINCT name_key) AS total FROM laps WHERE ${where}`).bind(...binds),
    // The revisions this car has laps under (the all-cars board takes each car's current one only)
    allCars
      ? deps.db.prepare("SELECT 1 AS physics WHERE 0")
      : deps.db.prepare("SELECT DISTINCT physics FROM laps WHERE track_id = ? AND vehicle = ? AND event = ? ORDER BY physics DESC").bind(track, vehicle, event),
  ];
  if (nameKey) {
    const meSub = `(SELECT lap_time_ms AS t, created_at AS c, id AS i FROM laps WHERE ${where} AND name_key = ? ORDER BY ${BOARD_ORDER} LIMIT 1)`;
    statements.push(
      // Direct seek to this driver's fastest lap instead of partitioning the whole board
      deps.db.prepare(`SELECT * FROM laps WHERE ${where} AND name_key = ? ORDER BY ${BOARD_ORDER} LIMIT 1`).bind(...binds, nameKey),
      deps.db
        // The drivers ahead, the slowest of them (place just above), and exact order position (skipping `ordered` scan when near=0)
        .prepare(
          `WITH me AS ${meSub}, b AS (SELECT lap_time_ms, created_at, id, ROW_NUMBER() OVER (PARTITION BY name_key ORDER BY ${BOARD_ORDER}) AS rn FROM laps WHERE ${where}) ` +
            `SELECT COALESCE(SUM(b.lap_time_ms < me.t), 0) AS ahead, MAX(CASE WHEN b.lap_time_ms < me.t THEN b.lap_time_ms END) AS above, ` +
            `COALESCE(SUM((b.lap_time_ms, b.created_at, b.id) < (me.t, me.c, me.i)), 0) AS before FROM me JOIN b ON b.rn = 1`,
        )
        .bind(...binds, nameKey, ...binds),
    );
    if (near > 0) {
      // The driver's position in the board's order, and the places either side of it
      statements.push(
        deps.db
          .prepare(`WITH o AS (${ordered}), me AS (SELECT pos FROM o WHERE name_key = ?) SELECT o.* FROM o, me WHERE o.pos BETWEEN me.pos - ? AND me.pos + ? ORDER BY o.pos`)
          .bind(...binds, nameKey, near, near),
      );
    }
  }
  let results: D1Result[];
  try {
    results = await deps.db.batch(statements);
  } catch (err) {
    // A database without migration 0022 holds no lap known to have had damage on
    if (damageOnly && missingDamageColumn(err)) return { status: 200, body: { laps: [], offset, total: 0, physics: [], me: null } };
    throw err;
  }
  const mine = nameKey ? (results[3].results[0] as unknown as LapRow | undefined) : undefined;
  const ahead = nameKey ? (results[4].results[0] as { ahead: number; above: number | null; before: number } | undefined) : undefined;
  const around = nameKey && near > 0 ? (results[5].results as unknown as (LapRow & { pos: number })[]) : [];
  const myPos = around.find((r) => r.name_key === nameKey)?.pos ?? (ahead !== undefined ? 1 + ahead.before : undefined);
  const body: Record<string, unknown> = {
    laps: (results[0].results as unknown as LapRow[]).map(entryOf),
    offset,
    total: (results[1].results[0] as { total: number } | undefined)?.total ?? 0,
    physics: (results[2].results as { physics: number }[]).map((r) => r.physics),
    me: mine ? { rank: 1 + (ahead?.ahead ?? 0), pos: myPos ?? 1 + (ahead?.ahead ?? 0), lap: entryOf(mine), aboveMs: ahead?.above ?? null } : null,
  };
  // Every car's revision on this board, so a client checks the rows against what this board took, not its own engine
  // choice
  if (allCars) body.current = currentPhysicsByCar(version);
  if (near > 0 && mine && around.length > 0) body.near = { pos: around[0].pos, laps: around.map(entryOf) };
  return { status: 200, body };
}

/** The lap's stored recording as JSON text, or null */
export async function ghostOf(deps: BoardDeps, id: string): Promise<string | null> {
  if (!LAP_ID_RE.test(id)) return null;
  const object = await deps.ghosts.get(ghostKey(id));
  return object ? object.text() : null;
}

export function boardDeps(env: Env, eventRule: EventRule): BoardDeps | null {
  if (!env.BOARD_DB || !env.GHOSTS) return null;
  return { db: env.BOARD_DB, ghosts: env.GHOSTS, eventRule, now: Date.now };
}

const MAX_RENAME_BYTES = 4096;
const MAX_NAME_LENGTH = 64;
const MAX_CODE_LENGTH = 16;

/**
 * A driver changes their name: the new one is claimed with their driver key (it must be free, lapsed or theirs
 * already), and when the key holds the old one, its laps (open and challenge boards) and race results move to the new
 * name and the old claim goes, free for anyone. A driver who already had laps under the new name keeps the fastest of
 * each class. Ghost files keep the name they were driven under.
 */
export async function renameDriver(deps: BoardDeps, request: Request): Promise<Answer> {
  const nowMs = deps.now();
  if (await overPostLimit(deps, request, nowMs)) return fail("Too many changes, try again later", 429);
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_RENAME_BYTES) return fail("Body is too large", 413);
  // A body sent without a length (chunked) is measured once read
  const text = await request.text();
  if (text.length > MAX_RENAME_BYTES) return fail("Body is too large", 413);
  let body: { from?: unknown; to?: unknown; code?: unknown; driverKey?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    return fail("Body is not valid JSON");
  }
  if (typeof body !== "object" || body === null) return fail("Body is not valid JSON");
  const from = typeof body.from === "string" ? body.from.trim() : "";
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (to.length === 0 || to.length > MAX_NAME_LENGTH || from.length > MAX_NAME_LENGTH) return fail("Invalid name");
  const code = typeof body.code === "string" ? body.code.trim() : null;
  if (code !== null && (code.length === 0 || code.length > MAX_CODE_LENGTH)) return fail("Invalid driver code");
  const badName = nameProblem(to);
  if (badName) return fail(badName);
  if (typeof body.driverKey !== "string" || !DRIVER_KEY_RE.test(body.driverKey)) {
    return fail("Missing driver key. Reload the game and try again");
  }
  const keyHash = await sha256Hex(body.driverKey);
  const fromKey = from ? driverNameKey(from) : "";
  const toKey = driverNameKey(to);

  // Whether this key holds the old name (itself, or through the name's account), read before the new one is claimed
  // (which may be the same name in other letters)
  const account = await accountOfKey(deps.db, keyHash);
  if (await isBanned(deps.db, keyHash, [fromKey, toKey], account?.accountId)) return fail(BANNED, 403);
  const oldOwner = fromKey
    ? await deps.db
        .prepare(`SELECT key_hash${account !== undefined ? ", account_id" : ""} FROM drivers WHERE name_key = ?`)
        .bind(fromKey)
        .first<NameOwner>()
    : null;
  const ownsOld = keyProvesName(oldOwner, keyHash, account?.accountId);
  if (!(await claimName(deps, toKey, keyHash, account, nowMs))) return { status: 409, body: { ok: false, error: NAME_TAKEN, taken: true } };

  let moved = 0;
  if (ownsOld && fromKey !== toKey) {
    // The driver's own laps already under the new name (from before): a driver keeps one lap per class, the faster
    const pairs = await deps.db
      .prepare(
        "SELECT f.id AS old_id, f.lap_time_ms AS old_ms, t.id AS new_id, t.lap_time_ms AS new_ms FROM laps f JOIN laps t ON t.track_id = f.track_id AND t.vehicle = f.vehicle AND t.physics = f.physics AND t.event = f.event AND t.assists = f.assists AND t.realism = f.realism AND t.surface = f.surface WHERE f.name_key = ? AND t.name_key = ?",
      )
      .bind(fromKey, toKey)
      .all<{ old_id: string; old_ms: number; new_id: string; new_ms: number }>();
    await deleteLaps(deps, pairs.results.map((p) => (p.new_ms <= p.old_ms ? p.old_id : p.new_id)));
    const count = await deps.db.prepare("SELECT COUNT(*) AS n FROM laps WHERE name_key = ?").bind(fromKey).first<{ n: number }>();
    moved = count?.n ?? 0;
    await deps.db.batch([
      deps.db.prepare("UPDATE laps SET name_key = ?, driver_name = ?, driver_code = COALESCE(?, driver_code) WHERE name_key = ?").bind(toKey, to, code, fromKey),
      deps.db.prepare("UPDATE race_cars SET name_key = ?, name = ?, code = COALESCE(?, code) WHERE name_key = ?").bind(toKey, to, code, fromKey),
      deps.db.prepare("DELETE FROM drivers WHERE name_key = ?").bind(fromKey),
    ]);
    await moveDriverAwards(deps.db, fromKey, toKey, to);
  } else if (ownsOld || fromKey === toKey) {
    // The same name in other letters or spacing: the boards show it as now written
    await deps.db.batch([
      deps.db.prepare("UPDATE laps SET driver_name = ?, driver_code = COALESCE(?, driver_code) WHERE name_key = ?").bind(to, code, toKey),
      deps.db.prepare("UPDATE race_cars SET name = ?, code = COALESCE(?, code) WHERE name_key = ?").bind(to, code, toKey),
    ]);
    await moveDriverAwards(deps.db, toKey, toKey, to);
  }
  return { status: 200, body: { ok: true, moved } };
}

/**
 * Resolves the driver name and three-letter code held by a driver key (POST /api/drivers/lookup), used when importing
 * a key file on another browser or device so a stale or omitted name in the file recovers the current identity on the
 * boards. When `name` (from the key file) is still actively claimed by this key (or its account), that claim is
 * preferred; otherwise the most recently seen active claim is returned. Only public display fields come back (no
 * hashes, account ids, or timestamps).
 */
export async function lookupDriver(deps: BoardDeps, request: Request): Promise<Answer> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_RENAME_BYTES) return fail("Body is too large", 413);
  const text = await request.text();
  if (text.length > MAX_RENAME_BYTES) return fail("Body is too large", 413);
  let body: { driverKey?: unknown; name?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    return fail("Body is not valid JSON");
  }
  if (typeof body !== "object" || body === null) return fail("Body is not valid JSON");
  if (typeof body.driverKey !== "string" || !DRIVER_KEY_RE.test(body.driverKey)) {
    return fail("Missing driver key. Reload the game and try again");
  }
  const rawHint = typeof body.name === "string" ? body.name.trim() : "";
  const hintKey = rawHint.length > 0 && rawHint.length <= MAX_NAME_LENGTH ? driverNameKey(rawHint) : "";

  const keyHash = await sha256Hex(body.driverKey);
  const cutoff = deps.now() - CLAIM_LAPSES_MS;
  const account = await accountOfKey(deps.db, keyHash);
  const accounts = account !== undefined;
  const accountId = account?.accountId ?? null;

  let matchedKey: string | null = null;
  if (hintKey) {
    const hinted = await deps.db
      .prepare(`SELECT key_hash, last_seen${accounts ? ", account_id" : ""} FROM drivers WHERE name_key = ?`)
      .bind(hintKey)
      .first<NameOwner & { last_seen: number }>();
    const active = hinted && (hinted.last_seen >= cutoff || (accounts && Boolean(hinted.account_id)));
    if (active && keyProvesName(hinted, keyHash, accountId)) matchedKey = hintKey;
  }

  if (!matchedKey) {
    const row = accounts
      ? accountId
        ? await deps.db
            .prepare(
              "SELECT name_key FROM drivers WHERE (key_hash = ? OR account_id = ?) AND (last_seen >= ? OR account_id IS NOT NULL) ORDER BY (CASE WHEN key_hash = ? THEN 1 ELSE 0 END) DESC, last_seen DESC, claimed_at DESC LIMIT 1",
            )
            .bind(keyHash, accountId, cutoff, keyHash)
            .first<{ name_key: string }>()
        : await deps.db
            .prepare(
              "SELECT name_key FROM drivers WHERE key_hash = ? AND (last_seen >= ? OR account_id IS NOT NULL) ORDER BY last_seen DESC, claimed_at DESC LIMIT 1",
            )
            .bind(keyHash, cutoff)
            .first<{ name_key: string }>()
      : await deps.db
          .prepare("SELECT name_key FROM drivers WHERE key_hash = ? AND last_seen >= ? ORDER BY last_seen DESC, claimed_at DESC LIMIT 1")
          .bind(keyHash, cutoff)
          .first<{ name_key: string }>();
    matchedKey = row?.name_key ?? null;
  }

  if (!matchedKey) return { status: 200, body: { ok: true, name: null, code: null, nameKey: null } };

  let display = await deps.db
    .prepare("SELECT driver_name AS name, driver_code AS code FROM laps WHERE name_key = ? ORDER BY created_at DESC LIMIT 1")
    .bind(matchedKey)
    .first<{ name: string; code: string }>();
  if (!display) {
    try {
      display = await deps.db
        .prepare("SELECT name, code FROM race_cars WHERE name_key = ? ORDER BY rowid DESC LIMIT 1")
        .bind(matchedKey)
        .first<{ name: string; code: string }>();
    } catch (err) {
      // Minimal databases without migration 0002 have no race_cars table
      if (!/no such table/i.test(String(err))) throw err;
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      name: display?.name ?? null,
      code: display?.code ?? null,
      nameKey: matchedKey,
    },
  };
}
