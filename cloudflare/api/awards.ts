/**
 * Driver badges and the weekly challenge's Hall of Fame (issue #129), on the lap boards' database:
 *   GET /api/hall-of-fame         -> { ok, current, events: [{ event, physics, trackId, vehicle, current, podium }],
 *                                      mostDecorated: [{ name, nameKey, gold, silver, bronze, total }] }
 *   GET /api/badges?names=a,b,... -> { ok, badges: { <name key>: [{ type, count, events?, boards?, note? }] } }
 *                                    (at most MAX_BADGE_NAMES names; more are refused)
 * and, for the owner (admin.ts, behind the admin key), the badges given by hand: list, grant, revoke.
 *
 * The weekly podiums. Each weekly challenge has its own board per physics revision (board.ts); its podium is the first
 * three drivers in the board's order (time, then who set it first). A week driven under both Physics V1 and V2 has a
 * podium under each, and both are kept: the Hall of Fame groups by week and named physics version ("v1", "v2",
 * lap-types.ts PHYSICS_VERSIONS). Should one version have more than one board in a week (a circuit restarted mid-week),
 * the newest board is that version's podium. The week running now shows its podium as it stands and wins no medal.
 * The first time a finished week's podium is read it is written to `driver_awards` (awarded_by 'auto', migration
 * 0008), once per week and version and never again, so a medal survives its laps (a claim that lapses, a merge on
 * rename); from then on that week is read from there.
 *
 * The badges (src/lib/net/awards.ts lists them for the game):
 *   weekly_gold/silver/bronze  the podiums above, finished weeks only, every week and version counted
 *   track_record               holds P1 on a contested open board (at least MIN_RECORD_DRIVERS unique drivers): a
 *                              circuit in this build's list (public/tracks/index.json) and a car on its shipping
 *                              physics revision there (excluding the hidden legacy LC26 classic engine)
 *   og                         has a lap on a Physics V1 board (any circuit, car or week): drove before Physics V2.
 *                              V1 boards are read only, so the rule never takes the badge from anyone who has it
 *   bulb                       given by hand, for an idea or a contribution, with a note
 *   creator                    the game's maker: a name claimed (board.ts) with a driver key whose SHA-256 is in the
 *                              Worker's CREATOR_KEY_HASH, or a name on a player account that such a key is on. Bound to
 *                              the key, not the name, so it follows a rename and never passes to whoever claims the
 *                              name after it lapses. No stored row, never by hand
 *   supporter                  supports LibreCorsa on Buy Me a Coffee (support.ts): a name held by a driver key a
 *                              supporter's code linked, or on that key's account; `monthly` while a subscription runs.
 *                              Bound to the key, like the Creator; no row here, never by hand from the awards routes
 *   goat                       (issue #181) at the top of the Hall of Fame's Most decorated list: the most golds, then
 *                              silvers, then bronzes of the finished weeks, at least one gold. Drivers tied on all
 *                              three share it. Worked out from the podiums on each read (src/lib/net/goat.ts, the rule
 *                              the Hall of Fame card marks its rows by too), so it moves on as soon as someone passes;
 *                              no stored row, never by hand
 * The owner may also give an OG or a track record by hand (set somewhere the boards don't see); the weekly medals come
 * from the boards alone.
 *
 * Every read here works on a database without migration 0008 too: the podiums are then worked out from the laps alone,
 * and there are no badges given by hand.
 */
import trackIndex from "../../public/tracks/index.json";
import { CIRCUIT_REVISION_STEP, PHYSICS_VERSIONS, shippingLapPhysicsVersion } from "../../src/lib/sim/lap-types";
import { isVehicleModelId, type VehicleModelId } from "../../src/types/f1";
import { VEHICLE_CLASS_IDS, vehicleClassOf, type VehicleClassId } from "../../src/lib/cars/vehicle-class";
import { MIDDLE_GEAR_CHALLENGE, challengeAt } from "../../src/lib/net/weekly-challenge";
import { compareMedals, goatKeys } from "../../src/lib/net/goat";
import type {
  BadgeType,
  DecoratedDriver,
  DriverBadge,
  HallOfFameAnswer,
  HallOfFameEvent,
  HallOfFameRecordHolders,
  ManualBadgeType,
  PodiumPlace,
  RecordBoard,
  RecordHolder,
} from "../../src/lib/net/awards";
import { driverNameKey, EVENT_ID_RE, missingKeptOrder } from "./board";
import { missingAccountsSchema } from "./name-proof";
import { forgetSharedRows, sharedRows } from "./shared-answers";
import { supporterNames } from "./support";
import type { D1Database } from "./types";

type Answer = { status: number; body: unknown };
const fail = (error: string, status = 400): Answer => ({ status, body: { ok: false, error } });

/** The same lists as src/lib/net/awards.ts (imported there as types only, so the Worker carries no client code) */
export const BADGE_TYPES: readonly BadgeType[] = ["creator", "goat", "stig", "weekly_gold", "weekly_silver", "weekly_bronze", "track_record", "og", "bulb", "supporter"];
export const MANUAL_BADGE_TYPES: readonly ManualBadgeType[] = ["bulb", "og", "track_record"];
export const MAX_BADGE_NAMES = 64;
/** Minimum distinct drivers on an open board before its P1 earns a Fastest Lap badge / Hall of Fame record */
export const MIN_RECORD_DRIVERS = 5;
export const MAX_NOTE_LENGTH = 140;
const KEY_HASH_RE = /^[0-9a-f]{64}$/;

/** The driver-key hashes of CREATOR_KEY_HASH (comma separated SHA-256 hex): anything else in the list is ignored */
export function parseCreatorKeyHashes(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(",").map((h) => h.trim().toLowerCase()))].filter((h) => KEY_HASH_RE.test(h));
}
const MAX_NAME_LENGTH = 64;
const MEDALS = ["weekly_gold", "weekly_silver", "weekly_bronze"] as const;
type Medal = (typeof MEDALS)[number];
const MEDAL_OF_PLACE: Record<1 | 2 | 3, Medal> = { 1: "weekly_gold", 2: "weekly_silver", 3: "weekly_bronze" };
const PLACE_OF_MEDAL: Record<Medal, 1 | 2 | 3> = { weekly_gold: 1, weekly_silver: 2, weekly_bronze: 3 };
/** Drivers listed as the most decorated and as top Fastest Lap record holders */
const MOST_DECORATED = 10;
const TOP_RECORD_HOLDERS = 10;

/** The circuits of this build (the list the game reads), whose open boards hold a track record */
const OFFICIAL_CIRCUITS: ReadonlySet<string> = new Set((trackIndex as { id: string }[]).map((t) => t.id));

/** True when a board belongs to a live official circuit and the car's shipping physics revision */
export function isOfficialRecordBoard(trackId: string, vehicle: string, physics: number): vehicle is VehicleModelId {
  return OFFICIAL_CIRCUITS.has(trackId) && isVehicleModelId(vehicle) && physics === shippingLapPhysicsVersion(vehicle, trackId);
}

/** One contested open board's P1 row from SQL (deduplicated per driver before counting drivers) */
export interface ContestedRecordRow {
  track_id: string;
  vehicle: string;
  physics: number;
  name_key: string;
  driver_name: string;
  lap_time_ms: number;
  drivers: number;
}

/**
 * Every contested Full-realism open board's P1 from the kept board order (migration 0021; 0023 indexes the boards by
 * event and realism): the boards from `board_counts_realism`, each one's first row from its order index, the lap by id
 */
export const CONTESTED_RECORDS_SUMMARY_SQL = `SELECT
  c.track_id,
  c.vehicle,
  c.physics,
  l.name_key,
  l.driver_name,
  l.lap_time_ms,
  c.drivers
FROM board_counts_realism c
JOIN laps l ON l.id = (
  SELECT b.lap_id
  FROM board_best_realism b
  WHERE b.track_id = c.track_id
    AND b.vehicle = c.vehicle
    AND b.physics = c.physics
    AND b.event = ''
    AND b.realism = 'full'
  ORDER BY b.lap_time_ms, b.created_at, b.lap_id
  LIMIT 1
)
WHERE c.event = '' AND c.realism = 'full' AND c.drivers >= ?`;

/** Before migration 0021: ranks every Full-realism open-board lap */
const CONTESTED_RECORDS_CTE = `WITH best AS (
  SELECT track_id, vehicle, physics, name_key, driver_name, lap_time_ms, created_at, id,
    ROW_NUMBER() OVER (PARTITION BY track_id, vehicle, physics, name_key ORDER BY lap_time_ms, created_at, id) AS rn
  FROM laps WHERE event = '' AND realism = 'full'
), ranked AS (
  SELECT track_id, vehicle, physics, name_key, driver_name, lap_time_ms,
    ROW_NUMBER() OVER (PARTITION BY track_id, vehicle, physics ORDER BY lap_time_ms, created_at, id) AS place,
    COUNT(*) OVER (PARTITION BY track_id, vehicle, physics) AS drivers
  FROM best WHERE rn = 1
)`;

/** How long the contested records are shared before they are worked out again (ms) */
export const RECORDS_KEPT_MS = 5 * 60_000;
/** How long the weekly podiums are shared before they are worked out again (ms) */
export const PODIUMS_KEPT_MS = 2 * 60_000;

/**
 * Every contested Full-realism open board's P1 (at least MIN_RECORD_DRIVERS drivers), read from the kept board order
 * (CONTESTED_RECORDS_CTE ranks the laps before migration 0021). The Hall of Fame and every badge read share these rows
 * for a few minutes (shared-answers.ts)
 */
export function contestedRecords(db: D1Database, nowMs: number): Promise<ContestedRecordRow[]> {
  return sharedRows(db, "contested-records:2", nowMs, RECORDS_KEPT_MS, async () => {
    try {
      return (await db.prepare(CONTESTED_RECORDS_SUMMARY_SQL).bind(MIN_RECORD_DRIVERS).all<ContestedRecordRow>()).results;
    } catch (err) {
      if (!missingKeptOrder(err)) throw err;
      return (
        await db
          .prepare(`${CONTESTED_RECORDS_CTE} SELECT track_id, vehicle, physics, name_key, driver_name, lap_time_ms, drivers FROM ranked WHERE place = 1 AND drivers >= ?`)
          .bind(MIN_RECORD_DRIVERS)
          .all<ContestedRecordRow>()
      ).results;
    }
  });
}

const compareRecordBoards = (a: RecordBoard, b: RecordBoard): number =>
  (b.drivers ?? 0) - (a.drivers ?? 0) ||
  (a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0) ||
  (a.vehicle < b.vehicle ? -1 : a.vehicle > b.vehicle ? 1 : 0);

/** Tallies live Fastest Lap record holders overall and per car class from contested open boards */
export function tallyRecordHolders(
  rows: readonly ContestedRecordRow[],
  minDrivers = MIN_RECORD_DRIVERS,
  limit = TOP_RECORD_HOLDERS,
): HallOfFameRecordHolders {
  interface Acc {
    name: string;
    nameKey: string;
    boards: RecordBoard[];
    byVehicle: Map<string, number>;
    competitionScore: number;
    bestDrivers: number;
  }

  const buildList = (subset: readonly ContestedRecordRow[]): RecordHolder[] => {
    const map = new Map<string, Acc>();
    for (const r of subset) {
      let acc = map.get(r.name_key);
      if (!acc) {
        acc = { name: r.driver_name || r.name_key, nameKey: r.name_key, boards: [], byVehicle: new Map(), competitionScore: 0, bestDrivers: -1 };
        map.set(r.name_key, acc);
      }
      if (r.drivers > acc.bestDrivers && r.driver_name) {
        acc.name = r.driver_name;
        acc.bestDrivers = r.drivers;
      }
      acc.boards.push({
        trackId: r.track_id,
        vehicle: r.vehicle,
        lapTimeMs: r.lap_time_ms,
        drivers: r.drivers,
      });
      acc.byVehicle.set(r.vehicle, (acc.byVehicle.get(r.vehicle) ?? 0) + 1);
      acc.competitionScore += r.drivers;
    }
    return [...map.values()]
      .sort(
        (a, b) =>
          b.boards.length - a.boards.length ||
          b.competitionScore - a.competitionScore ||
          (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      )
      .slice(0, limit)
      .map((acc) => ({
        name: acc.name,
        nameKey: acc.nameKey,
        count: acc.boards.length,
        byVehicle: [...acc.byVehicle.entries()]
          .map(([vehicle, count]) => ({ vehicle, count }))
          .sort((a, b) => b.count - a.count || (a.vehicle < b.vehicle ? -1 : a.vehicle > b.vehicle ? 1 : 0)),
        boards: acc.boards.sort(compareRecordBoards),
      }));
  };

  const valid = rows.filter((r) => r.drivers >= minDrivers && isOfficialRecordBoard(r.track_id, r.vehicle, r.physics));
  const byClass: Partial<Record<VehicleClassId, RecordHolder[]>> = {};
  for (const classId of VEHICLE_CLASS_IDS) {
    const inClass = valid.filter((r) => vehicleClassOf(r.vehicle) === classId);
    if (inClass.length > 0) {
      byClass[classId] = buildList(inClass);
    }
  }
  return {
    minDrivers,
    overall: buildList(valid),
    byClass,
  };
}

/**
 * The named physics version of a lap revision: "v1", "v2" (the circuit's restarts and the LC26's and LC-LMDH's offsets
 * set aside), else "r<n>" for a revision older than every named one
 */
export function physicsIdOf(revision: number): string {
  const p = ((revision % CIRCUIT_REVISION_STEP) + CIRCUIT_REVISION_STEP) % CIRCUIT_REVISION_STEP;
  const named = PHYSICS_VERSIONS.find(
    (v) =>
      p === v.physics ||
      p === v.physics + v.lc26Offset ||
      ("priorLc26Offsets" in v && v.priorLc26Offsets.some((o) => p === v.physics + o)) ||
      p === v.physics + v.lmdhOffset ||
      ("priorLmdhOffsets" in v && v.priorLmdhOffsets.some((o) => p === v.physics + o)),
  );
  return named ? named.name.toLowerCase() : `r${p}`;
}

/** The lap revisions (on a circuit never restarted, mod CIRCUIT_REVISION_STEP) of Physics V1: what makes an OG */
const OG_REVISIONS: readonly number[] = [PHYSICS_VERSIONS[0].physics, PHYSICS_VERSIONS[0].physics + PHYSICS_VERSIONS[0].lc26Offset];

/** A row of a weekly board: one driver's fastest lap there (the SQL below), or any lap (the checks) */
export interface PodiumRow {
  event: string;
  physics: number;
  track_id: string;
  vehicle: string;
  name_key: string;
  driver_name: string;
  lap_time_ms: number;
  created_at: number;
  id: string;
}

/** A podium worked out from the laps, with the board revision it was read from */
export type LiveEvent = HallOfFameEvent & { revision: number };

/** A week is finished once another has started: an id before the week running now */
export const weekFinished = (event: string, nowMs: number): boolean => event < challengeAt(nowMs).id;

/**
 * The podiums of the weekly boards: per week and board revision, each driver once (their fastest lap), in the board's
 * order (time, then who set it first, then the row), the first three; then per week and named version, the newest
 * board's. Newest week first, V2 before V1.
 */
export function rankPodiums(rows: readonly PodiumRow[], nowMs: number): LiveEvent[] {
  const boards = new Map<string, PodiumRow[]>();
  for (const r of rows) {
    if (!EVENT_ID_RE.test(r.event) || !Number.isFinite(r.lap_time_ms)) continue;
    const k = `${r.event}|${r.physics}`;
    const list = boards.get(k);
    if (list) list.push(r);
    else boards.set(k, [r]);
  }
  const byVersion = new Map<string, LiveEvent>();
  for (const list of boards.values()) {
    list.sort((a, b) => a.lap_time_ms - b.lap_time_ms || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const seen = new Set<string>();
    const podium: PodiumPlace[] = [];
    for (const r of list) {
      if (seen.has(r.name_key)) continue;
      seen.add(r.name_key);
      podium.push({ place: (podium.length + 1) as 1 | 2 | 3, name: r.driver_name, nameKey: r.name_key, lapTimeMs: r.lap_time_ms });
      if (podium.length === 3) break;
    }
    const first = list[0];
    const physics = physicsIdOf(first.physics);
    const key = `${first.event}|${physics}`;
    const had = byVersion.get(key);
    if (had && had.revision > first.physics) continue;
    byVersion.set(key, {
      event: first.event,
      physics,
      revision: first.physics,
      trackId: first.track_id,
      vehicle: first.vehicle,
      current: !weekFinished(first.event, nowMs),
      podium,
    });
  }
  return sortEvents([...byVersion.values()]);
}

function sortEvents<T extends { event: string; physics: string }>(events: T[]): T[] {
  return events.sort((a, b) => (a.event !== b.event ? (a.event < b.event ? 1 : -1) : a.physics < b.physics ? 1 : a.physics > b.physics ? -1 : 0));
}

/**
 * The most decorated drivers of these podiums, finished weeks only: most golds, then silvers, then bronzes (goat.ts
 * compareMedals), then name. `limit` Infinity keeps every driver (the GOAT is worked out from all of them).
 */
export function tallyMostDecorated(events: readonly HallOfFameEvent[], limit = MOST_DECORATED): DecoratedDriver[] {
  const tally = new Map<string, DecoratedDriver>();
  // Newest week first, so a driver is listed under the name they last won with
  for (const e of events) {
    if (e.current) continue;
    for (const p of e.podium) {
      const d = tally.get(p.nameKey) ?? { name: p.name, nameKey: p.nameKey, gold: 0, silver: 0, bronze: 0, total: 0 };
      if (p.place === 1) d.gold++;
      else if (p.place === 2) d.silver++;
      else d.bronze++;
      d.total++;
      tally.set(p.nameKey, d);
    }
  }
  return [...tally.values()]
    .sort((a, b) => compareMedals(a, b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
}

/** A stored award (migration 0008) */
export interface AwardRow {
  id: number;
  name_key: string;
  badge_type: BadgeType;
  event_id: string;
  physics: string;
  note: string;
  awarded_at: number;
  awarded_by: string;
  driver_name: string;
  track_id: string;
  vehicle: string;
  lap_time_ms: number | null;
}

/** Null when the read fails: the awards table of migration 0008 is not there yet */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** The weekly boards with drivers on them (migration 0017; 0023 indexes `board_counts` by event) */
export const WEEKLY_BOARDS_SUMMARY_SQL =
  "SELECT track_id, vehicle, physics, event FROM board_counts WHERE event > '' AND drivers > 0";
/** One weekly board's first three drivers, from its kept order */
export const WEEKLY_PODIUM_BOARD_SQL = `SELECT b.event, b.physics, b.track_id, b.vehicle, b.name_key, l.driver_name, b.lap_time_ms, b.created_at, b.lap_id AS id
FROM board_best b
JOIN laps l ON l.id = b.lap_id
WHERE b.track_id = ? AND b.vehicle = ? AND b.physics = ? AND b.event = ?
ORDER BY b.lap_time_ms, b.created_at, b.lap_id
LIMIT 3`;

/** The Middle Gear board's leader, from its kept order */
export const STIG_LEADER_SUMMARY_SQL =
  "SELECT name_key FROM board_best WHERE track_id = ? AND vehicle = ? AND physics = ? AND event = ? ORDER BY lap_time_ms, created_at, lap_id LIMIT 1";

/** Before migration 0017: each driver's fastest lap on each weekly board, the first three of each */
const PODIUM_SQL = `WITH best AS (
  SELECT event, physics, track_id, vehicle, name_key, driver_name, lap_time_ms, created_at, id,
    ROW_NUMBER() OVER (PARTITION BY event, physics, name_key ORDER BY lap_time_ms, created_at, id) AS rn
  FROM laps WHERE event != ''
), placed AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY event, physics ORDER BY lap_time_ms, created_at, id) AS place FROM best WHERE rn = 1
)
SELECT event, physics, track_id, vehicle, name_key, driver_name, lap_time_ms, created_at, id FROM placed WHERE place <= 3`;

/**
 * Every weekly board's first three, shared for a couple of minutes like the records: the boards from `board_counts`,
 * then three rows of each board's kept order (PODIUM_SQL ranks every weekly lap before migration 0017). Every board is
 * read, archived weeks too: the rows are shared by every caller, so they must not depend on one caller's view of the
 * archive. A finished week is archived by ARCHIVE_WEEK_SQL, which ranks its laps again as it writes, so a podium a few
 * minutes old is never kept
 */
function weeklyPodiumRows(db: D1Database, nowMs: number): Promise<PodiumRow[]> {
  return sharedRows(db, "weekly-podiums:1", nowMs, PODIUMS_KEPT_MS, async () => {
    try {
      const boards = (
        await db.prepare(WEEKLY_BOARDS_SUMMARY_SQL).all<{ track_id: string; vehicle: string; physics: number; event: string }>()
      ).results.filter((b) => EVENT_ID_RE.test(b.event));
      if (boards.length === 0) return [];
      const reads = await db.batch(boards.map((b) => db.prepare(WEEKLY_PODIUM_BOARD_SQL).bind(b.track_id, b.vehicle, b.physics, b.event)));
      return reads.flatMap((r) => r.results as unknown as PodiumRow[]);
    } catch (err) {
      if (!missingKeptOrder(err)) throw err;
      return (await db.prepare(PODIUM_SQL).all<PodiumRow>()).results;
    }
  });
}

/** The finished weeks' podiums kept in `driver_awards`, as podiums */
function archivedEvents(rows: readonly AwardRow[]): HallOfFameEvent[] {
  const groups = new Map<string, HallOfFameEvent>();
  for (const r of rows) {
    if (!(MEDALS as readonly string[]).includes(r.badge_type)) continue;
    const k = `${r.event_id}|${r.physics}`;
    const g = groups.get(k) ?? { event: r.event_id, physics: r.physics, trackId: r.track_id, vehicle: r.vehicle, current: false, podium: [] };
    g.podium.push({ place: PLACE_OF_MEDAL[r.badge_type as Medal], name: r.driver_name || r.name_key, nameKey: r.name_key, lapTimeMs: r.lap_time_ms });
    groups.set(k, g);
  }
  for (const g of groups.values()) g.podium.sort((a, b) => a.place - b.place);
  return [...groups.values()];
}

/**
 * Atomically archives a finished week's top-3 podium by ranking `laps` at write time and guarding against any
 * existing `auto` rows for that `(event_id, physics)`. One statement per week ensures concurrent readers cannot
 * interleave duplicate medals and a stale reader in flight during an admin lap deletion cannot re-insert the deleted
 * lap's driver.
 */
const ARCHIVE_WEEK_SQL = `WITH best AS (
  SELECT name_key, driver_name, track_id, vehicle, lap_time_ms, created_at, id,
    ROW_NUMBER() OVER (PARTITION BY name_key ORDER BY lap_time_ms, created_at, id) AS rn
  FROM laps
  WHERE event = ? AND physics = ?
), placed AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY lap_time_ms, created_at, id) AS place
  FROM best WHERE rn = 1
)
INSERT INTO driver_awards (
  name_key, badge_type, event_id, physics, note, awarded_at, awarded_by,
  driver_name, track_id, vehicle, lap_time_ms
)
SELECT
  name_key,
  CASE place WHEN 1 THEN 'weekly_gold' WHEN 2 THEN 'weekly_silver' ELSE 'weekly_bronze' END,
  ?, ?, '', ?, 'auto',
  driver_name, track_id, vehicle, lap_time_ms
FROM placed
WHERE place <= 3
  AND NOT EXISTS (
    SELECT 1 FROM driver_awards
    WHERE event_id = ? AND physics = ? AND awarded_by = 'auto'
  )`;

/**
 * Every week's podiums: the finished weeks from the archive (writing there any finished week not in it yet), the week
 * running now from its board. Without migration 0008, every week from its board.
 */
export async function hallOfFameEvents(db: D1Database, nowMs: number): Promise<HallOfFameEvent[]> {
  const live = rankPodiums(await weeklyPodiumRows(db, nowMs), nowMs);
  const readArchived = () =>
    orNull(async () =>
      (await db.prepare("SELECT * FROM driver_awards WHERE awarded_by = 'auto' AND badge_type IN ('weekly_gold', 'weekly_silver', 'weekly_bronze')").all<AwardRow>()).results,
    );
  const archived = await readArchived();
  const strip = ({ revision: _revision, ...e }: LiveEvent): HallOfFameEvent => e;
  if (archived === null) return live.map(strip);

  const kept = new Set(archived.map((r) => `${r.event_id}|${r.physics}`));
  const toKeep = live.filter((e) => !e.current && !kept.has(`${e.event}|${e.physics}`));
  let effectiveArchived = archived;
  if (toKeep.length > 0) {
    // Archive each finished week in its own atomic statement so a conflict on one week never rolls back another
    for (const e of toKeep) {
      await orNull(() =>
        db
          .prepare(ARCHIVE_WEEK_SQL)
          .bind(e.event, e.revision, e.event, e.physics, nowMs, e.event, e.physics)
          .run(),
      );
    }
    const refreshed = await readArchived();
    if (refreshed !== null) effectiveArchived = refreshed;
  }
  const archivedKeys = new Set(effectiveArchived.map((r) => `${r.event_id}|${r.physics}`));
  const unarchivedFallback = toKeep.filter((e) => !archivedKeys.has(`${e.event}|${e.physics}`)).map(strip);
  const finished = [...archivedEvents(effectiveArchived), ...unarchivedFallback];
  const current = live.filter((e) => e.current).map(strip);
  return sortEvents([...finished, ...current]);
}

export async function hallOfFame(db: D1Database, nowMs: number): Promise<Answer> {
  const [events, records] = await Promise.all([hallOfFameEvents(db, nowMs), contestedRecords(db, nowMs)]);
  const body: HallOfFameAnswer = {
    ok: true,
    current: challengeAt(nowMs).id,
    events,
    mostDecorated: tallyMostDecorated(events),
    recordHolders: tallyRecordHolders(records),
  };
  return { status: 200, body };
}

/** The name keys of a `names=` list: each once, sorted canonically; null when there are too many or one is too long */
export function parseBadgeNames(raw: string | null): string[] | null {
  if (raw === null) return [];
  const parts = raw.split(",");
  if (parts.length > MAX_BADGE_NAMES * 2) return null;
  const seen = new Set<string>();
  for (const part of parts) {
    if (part.length > MAX_NAME_LENGTH) return null;
    const key = driverNameKey(part);
    if (key) seen.add(key);
  }
  if (seen.size > MAX_BADGE_NAMES) return null;
  return [...seen].sort();
}

/**
 * Which of these names (keys) the game's maker holds: claimed by one of `creatorKeyHashes`, or on a player account
 * one of them is on (migration 0011; without it, the claim alone)
 */
async function creatorNames(db: D1Database, keys: readonly string[], creatorKeyHashes: readonly string[]): Promise<{ results: { name_key: string }[] }> {
  if (creatorKeyHashes.length === 0) return { results: [] };
  const marks = keys.map(() => "?").join(", ");
  const creators = creatorKeyHashes.map(() => "?").join(", ");
  try {
    return await db
      .prepare(
        `SELECT name_key FROM drivers WHERE name_key IN (${marks}) AND (key_hash IN (${creators}) OR account_id IN (SELECT account_id FROM account_keys WHERE key_hash IN (${creators})))`,
      )
      .bind(...keys, ...creatorKeyHashes, ...creatorKeyHashes)
      .all<{ name_key: string }>();
  } catch (err) {
    if (!missingAccountsSchema(err)) throw err;
    return db
      .prepare(`SELECT name_key FROM drivers WHERE name_key IN (${marks}) AND key_hash IN (${creators})`)
      .bind(...keys, ...creatorKeyHashes)
      .all<{ name_key: string }>();
  }
}

/** The OG drivers among `keys`: PK lookup on `driver_og` (migration 0024), falling back to `laps` on older schemas */
export const OG_DRIVERS_SUMMARY_SQL = (marks: string) => `SELECT name_key FROM driver_og WHERE name_key IN (${marks})`;

function missingDriverOg(err: unknown): boolean {
  return /no such table: driver_og/i.test(err instanceof Error ? err.message : String(err));
}

async function ogDriverNames(db: D1Database, keys: readonly string[], marks: string): Promise<{ results: { name_key: string }[] }> {
  try {
    return await db.prepare(OG_DRIVERS_SUMMARY_SQL(marks)).bind(...keys).all<{ name_key: string }>();
  } catch (err) {
    if (!missingDriverOg(err)) throw err;
    return db
      .prepare(`SELECT DISTINCT name_key FROM laps WHERE name_key IN (${marks}) AND (physics % ${CIRCUIT_REVISION_STEP}) IN (${OG_REVISIONS.join(", ")})`)
      .bind(...keys)
      .all<{ name_key: string }>();
  }
}

/**
 * The badges of these drivers (name keys): what their podiums, records and V1 laps say, the GOAT for the top of the
 * Most decorated list, what was given by hand, and the Creator for a name held by one of `creatorKeyHashes`. `events`
 * is the Hall of Fame, when already read.
 */
export async function badgesOf(
  db: D1Database,
  keys: readonly string[],
  nowMs: number,
  events?: readonly HallOfFameEvent[],
  creatorKeyHashes: readonly string[] = [],
): Promise<Record<string, DriverBadge[]>> {
  const out: Record<string, DriverBadge[]> = Object.create(null);
  if (keys.length === 0) return out;
  const marks = keys.map(() => "?").join(", ");
  const mgPhysics = shippingLapPhysicsVersion(MIDDLE_GEAR_CHALLENGE.vehicle, MIDDLE_GEAR_CHALLENGE.trackId);
  const [weeks, records, og, manual, creators, stigLeader, supporters] = await Promise.all([
    events ? Promise.resolve(events) : hallOfFameEvents(db, nowMs),
    // Every contested board's P1, shared; the names asked for are picked out below
    contestedRecords(db, nowMs),
    ogDriverNames(db, keys, marks),
    orNull(async () =>
      (await db.prepare(`SELECT * FROM driver_awards WHERE awarded_by != 'auto' AND name_key IN (${marks}) ORDER BY awarded_at DESC, id DESC`).bind(...keys).all<AwardRow>()).results,
    ),
    creatorNames(db, keys, creatorKeyHashes),
    db
      .prepare(STIG_LEADER_SUMMARY_SQL)
      .bind(MIDDLE_GEAR_CHALLENGE.trackId, MIDDLE_GEAR_CHALLENGE.vehicle, mgPhysics, MIDDLE_GEAR_CHALLENGE.id)
      .first<{ name_key: string }>()
      .catch((err: unknown) => {
        if (!missingKeptOrder(err)) throw err;
        return db
          .prepare("SELECT name_key FROM laps WHERE event = ? AND track_id = ? AND vehicle = ? AND physics = ? ORDER BY lap_time_ms, created_at, id LIMIT 1")
          .bind(MIDDLE_GEAR_CHALLENGE.id, MIDDLE_GEAR_CHALLENGE.trackId, MIDDLE_GEAR_CHALLENGE.vehicle, mgPhysics)
          .first<{ name_key: string }>();
      }),
    supporterNames(db, keys),
  ]);

  const wanted = new Set(keys);
  const add = (key: string, type: BadgeType): DriverBadge => {
    const list = (out[key] ??= []);
    let b = list.find((x) => x.type === type);
    if (!b) {
      b = { type, count: 0 };
      list.push(b);
    }
    return b;
  };

  for (const e of weeks) {
    if (e.current) continue;
    for (const p of e.podium) {
      if (!wanted.has(p.nameKey)) continue;
      const b = add(p.nameKey, MEDAL_OF_PLACE[p.place]);
      b.count++;
      (b.events ??= []).push({ event: e.event, physics: e.physics });
    }
  }
  for (const r of records) {
    if (!wanted.has(r.name_key) || !isOfficialRecordBoard(r.track_id, r.vehicle, r.physics)) continue;
    const b = add(r.name_key, "track_record");
    b.count++;
    (b.boards ??= []).push({
      trackId: r.track_id,
      vehicle: r.vehicle,
      lapTimeMs: r.lap_time_ms,
      drivers: r.drivers,
    });
  }
  // Ranked over every driver's medals, not only the names asked for, nor only the ten the Hall of Fame lists
  for (const k of goatKeys(tallyMostDecorated(weeks, Infinity))) {
    if (wanted.has(k)) add(k, "goat").count = 1;
  }
  if (stigLeader && wanted.has(stigLeader.name_key)) add(stigLeader.name_key, "stig").count = 1;
  for (const r of og.results) add(r.name_key, "og").count = 1;
  for (const r of creators.results) add(r.name_key, "creator").count = 1;
  for (const r of supporters) {
    if (!wanted.has(r.name_key)) continue;
    const b = add(r.name_key, "supporter");
    b.count = 1;
    if (r.monthly === 1) b.monthly = true;
  }
  for (const r of manual ?? []) {
    if (!wanted.has(r.name_key) || !(MANUAL_BADGE_TYPES as readonly string[]).includes(r.badge_type)) continue;
    const b = add(r.name_key, r.badge_type);
    if (r.badge_type === "og") b.count = 1;
    else b.count++;
    // The newest note (rows come newest first)
    if (r.note && b.note === undefined) b.note = r.note;
  }
  const order = (t: BadgeType) => BADGE_TYPES.indexOf(t);
  const canonical: Record<string, DriverBadge[]> = Object.create(null);
  for (const k of [...Object.keys(out)].sort()) {
    for (const b of out[k]) {
      if (b.boards && b.boards.length > 1) b.boards.sort(compareRecordBoards);
    }
    canonical[k] = out[k].sort((a, b) => order(a.type) - order(b.type));
  }
  return canonical;
}

export async function listBadges(db: D1Database, url: URL, nowMs: number, creatorKeyHashes: readonly string[] = []): Promise<Answer> {
  const keys = parseBadgeNames(url.searchParams.get("names"));
  if (keys === null) return fail(`At most ${MAX_BADGE_NAMES} names of up to ${MAX_NAME_LENGTH} characters`);
  return { status: 200, body: { ok: true, badges: await badgesOf(db, keys, nowMs, undefined, creatorKeyHashes) } };
}

/* The owner's side (admin.ts serves it behind the admin key) ------------------------------------------------------- */

export interface AwardInput {
  nameKey: string;
  name: string;
  badge: ManualBadgeType;
  note: string;
}

/** A grant as sent ({ name, badge?, note? }), checked: the badge defaults to the Bulb, a note is plain text */
export function checkAwardInput(body: unknown): { ok: true; award: AwardInput } | { ok: false; error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, error: "Body is not valid JSON" };
  const b = body as { name?: unknown; nameKey?: unknown; name_key?: unknown; badge?: unknown; badge_type?: unknown; note?: unknown };
  const rawName = typeof b.name === "string" ? b.name : typeof b.nameKey === "string" ? b.nameKey : typeof b.name_key === "string" ? b.name_key : "";
  const name = rawName.trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return { ok: false, error: "A driver name of 1 to 64 characters is needed" };
  const nameKey = driverNameKey(name);
  if (nameKey.includes(",")) return { ok: false, error: "A driver name can't hold a comma" };
  const rawBadge = b.badge !== undefined ? b.badge : b.badge_type;
  const badge = rawBadge === undefined || rawBadge === null || rawBadge === "" ? "bulb" : rawBadge;
  if (!(MANUAL_BADGE_TYPES as readonly unknown[]).includes(badge)) {
    return { ok: false, error: `Only ${MANUAL_BADGE_TYPES.join(", ")} can be given by hand: the weekly medals come from the boards` };
  }
  if (b.note !== undefined && b.note !== null && typeof b.note !== "string") return { ok: false, error: "The note must be text" };
  // Control characters go, runs of spaces close up
  const note = (typeof b.note === "string" ? b.note : "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (note.length > MAX_NOTE_LENGTH) return { ok: false, error: `A note of up to ${MAX_NOTE_LENGTH} characters` };
  return { ok: true, award: { nameKey, name, badge: badge as ManualBadgeType, note } };
}

/** An award as the owner's page reads it */
export const awardOf = (r: AwardRow) => ({
  id: r.id,
  nameKey: r.name_key,
  name: r.driver_name || r.name_key,
  badge: r.badge_type,
  event: r.event_id,
  physics: r.physics,
  note: r.note,
  awardedAt: r.awarded_at,
  awardedBy: r.awarded_by,
});
export type AdminAward = ReturnType<typeof awardOf>;

/** The badges given by hand, newest first (with `all`, the archived podiums too); with `q`, the drivers whose name has it */
export async function listAwards(db: D1Database, opts: { all?: boolean; q?: string } = {}): Promise<{ awards: AdminAward[]; drivers: { nameKey: string; name: string }[] }> {
  const rows = await db
    .prepare(`SELECT * FROM driver_awards ${opts.all ? "" : "WHERE awarded_by != 'auto'"} ORDER BY awarded_at DESC, id DESC LIMIT 500`)
    .all<AwardRow>();
  let drivers: { nameKey: string; name: string }[] = [];
  const q = opts.q ? driverNameKey(opts.q).slice(0, MAX_NAME_LENGTH) : "";
  if (q) {
    // LIKE with its wildcards taken as letters
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const found = await db
      .prepare(
        // The 20 names first, then the name each shows: looked up for every match, a short search read thousands of laps
        "SELECT d.name_key AS nameKey, COALESCE((SELECT driver_name FROM laps WHERE laps.name_key = d.name_key ORDER BY created_at DESC LIMIT 1), d.name_key) AS name FROM (SELECT name_key, last_seen FROM drivers WHERE name_key LIKE ? ESCAPE '\\' ORDER BY last_seen DESC LIMIT 20) d ORDER BY d.last_seen DESC",
      )
      .bind(like)
      .all<{ nameKey: string; name: string }>();
    drivers = found.results.map((d) => ({ nameKey: String(d.nameKey), name: String(d.name) }));
  }
  return { awards: rows.results.map(awardOf), drivers };
}

/** Gives a badge by hand; giving it again replaces its note */
export async function grantAward(db: D1Database, award: AwardInput, nowMs: number): Promise<AdminAward | null> {
  const row = await db
    .prepare(
      "INSERT INTO driver_awards (name_key, badge_type, event_id, physics, note, awarded_at, awarded_by, driver_name) VALUES (?, ?, '', '', ?, ?, 'admin', ?) ON CONFLICT (name_key, badge_type, event_id, physics) DO UPDATE SET note = excluded.note, driver_name = excluded.driver_name, awarded_at = excluded.awarded_at, awarded_by = 'admin' RETURNING *",
    )
    .bind(award.nameKey, award.badge, award.note, nowMs, award.name)
    .first<AwardRow>();
  return row ? awardOf(row) : null;
}

/** Takes an award back (one given by hand, or an archived podium the owner strikes out); how many rows went */
export async function revokeAward(db: D1Database, id: number): Promise<number> {
  const done = await db.prepare("DELETE FROM driver_awards WHERE id = ?").bind(id).run();
  return done.meta.changes ?? 0;
}

/**
 * Rebuilds archived `auto` weekly podiums in place for the given (event, physics) boards, preserving other drivers'
 * archived medals (even if their laps were later purged) and filling freed spots from remaining laps. When
 * `excludeRemovedFromLaps` is set, removed drivers are never re-added from `laps` even if rows remain in the table.
 * Leaves manual (`awarded_by != 'auto'`) awards untouched.
 */
export async function invalidateAutoWeeklyAwards(
  db: D1Database,
  targets: readonly { event: string; physics: number | string; nameKey?: string }[],
  opts: { excludeRemovedFromLaps?: boolean } = {},
): Promise<number> {
  const buckets = new Map<string, { event: string; physics: string; removed: Set<string> | null }>();
  for (const t of targets) {
    if (!EVENT_ID_RE.test(t.event)) continue;
    const physics = typeof t.physics === "number" ? physicsIdOf(t.physics) : t.physics.trim().toLowerCase();
    if (!physics) continue;
    const k = `${t.event}|${physics}`;
    let entry = buckets.get(k);
    if (!entry) {
      entry = { event: t.event, physics, removed: t.nameKey ? new Set([t.nameKey]) : null };
      buckets.set(k, entry);
    } else if (entry.removed !== null) {
      if (t.nameKey) entry.removed.add(t.nameKey);
      else entry.removed = null;
    }
  }
  if (buckets.size === 0) return 0;
  let touched = 0;
  for (const { event, physics, removed } of buckets.values()) {
    const res = await orNull(async () => {
      const existing = (
        await db
          .prepare("SELECT * FROM driver_awards WHERE awarded_by = 'auto' AND event_id = ? AND physics = ?")
          .bind(event, physics)
          .all<AwardRow>()
      ).results;
      if (existing.length === 0) return 0;
      // Deleting a lap for a driver who was not on the archived podium leaves archived medals untouched
      if (removed !== null && !existing.some((r) => removed.has(r.name_key))) return 0;

      // Preserve surviving archived podium winners even if their laps were previously purged (e.g. claim lapse)
      const kept = removed === null ? [] : existing.filter((r) => !removed.has(r.name_key));
      const fallbackMeta = existing[0];

      const rawLaps = (
        await db
          .prepare("SELECT physics, track_id, vehicle, name_key, driver_name, lap_time_ms, created_at, id FROM laps WHERE event = ?")
          .bind(event)
          .all<{
            physics: number;
            track_id: string;
            vehicle: string;
            name_key: string;
            driver_name: string;
            lap_time_ms: number;
            created_at: number;
            id: string;
          }>()
      ).results.filter((r) => physicsIdOf(r.physics) === physics && Number.isFinite(r.lap_time_ms));
      const maxRev = rawLaps.reduce((m, r) => (r.physics > m ? r.physics : m), -Infinity);
      const revLaps = rawLaps.filter((r) => r.physics === maxRev);
      revLaps.sort((a, b) => a.lap_time_ms - b.lap_time_ms || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      interface Candidate {
        nameKey: string;
        driverName: string;
        trackId: string;
        vehicle: string;
        lapTimeMs: number | null;
        awardedAt: number;
        placeOrder: number;
        createdAt: number;
        id: string;
      }
      const candidates: Candidate[] = kept.map((r) => ({
        nameKey: r.name_key,
        driverName: r.driver_name || r.name_key,
        trackId: r.track_id,
        vehicle: r.vehicle,
        lapTimeMs: r.lap_time_ms,
        awardedAt: r.awarded_at,
        placeOrder: (MEDALS as readonly string[]).includes(r.badge_type) ? PLACE_OF_MEDAL[r.badge_type as Medal] : 4,
        createdAt: 0,
        id: "",
      }));
      const seen = new Set(kept.map((r) => r.name_key));
      if (opts.excludeRemovedFromLaps && removed !== null) {
        for (const key of removed) seen.add(key);
      }
      for (const l of revLaps) {
        if (seen.has(l.name_key)) continue;
        seen.add(l.name_key);
        candidates.push({
          nameKey: l.name_key,
          driverName: l.driver_name,
          trackId: l.track_id || fallbackMeta.track_id,
          vehicle: l.vehicle || fallbackMeta.vehicle,
          lapTimeMs: l.lap_time_ms,
          awardedAt: fallbackMeta.awarded_at,
          placeOrder: 4,
          createdAt: l.created_at,
          id: l.id,
        });
      }
      // If any kept archived medal has no stored lap time, preserve kept podium order ahead of lap-table backfill
      const anyKeptMissingTime = kept.some((r) => r.lap_time_ms === null || !Number.isFinite(r.lap_time_ms));
      if (anyKeptMissingTime) {
        candidates.sort((a, b) => {
          const aKept = a.placeOrder <= 3 ? 0 : 1;
          const bKept = b.placeOrder <= 3 ? 0 : 1;
          if (aKept !== bKept) return aKept - bKept;
          if (aKept === 0) return a.placeOrder - b.placeOrder;
          return (
            (a.lapTimeMs ?? Infinity) - (b.lapTimeMs ?? Infinity) ||
            a.createdAt - b.createdAt ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
          );
        });
      } else {
        candidates.sort(
          (a, b) =>
            (a.lapTimeMs ?? Infinity) - (b.lapTimeMs ?? Infinity) ||
            a.placeOrder - b.placeOrder ||
            a.createdAt - b.createdAt ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      }
      const next = candidates.slice(0, 3);
      await db.batch([
        db.prepare("DELETE FROM driver_awards WHERE awarded_by = 'auto' AND event_id = ? AND physics = ?").bind(event, physics),
        ...next.map((c, idx) =>
          db
            .prepare(
              "INSERT INTO driver_awards (name_key, badge_type, event_id, physics, note, awarded_at, awarded_by, driver_name, track_id, vehicle, lap_time_ms) VALUES (?, ?, ?, ?, '', ?, 'auto', ?, ?, ?, ?)",
            )
            .bind(
              c.nameKey,
              MEDAL_OF_PLACE[(idx + 1) as 1 | 2 | 3],
              event,
              physics,
              c.awardedAt,
              c.driverName,
              c.trackId,
              c.vehicle,
              c.lapTimeMs,
            ),
        ),
      ]);
      return existing.length;
    });
    touched += res ?? 0;
  }
  return touched;
}

/**
 * Refreshes archived `auto` weekly podiums for every finished week where `nameKey` holds an auto medal, removing
 * `nameKey` while keeping other drivers' archived medals intact and filling freed spots from remaining laps.
 */
export async function invalidateAutoWeeklyAwardsForDriver(db: D1Database, nameKey: string): Promise<number> {
  const key = driverNameKey(nameKey);
  if (!key) return 0;
  const rows = await orNull(async () =>
    (
      await db
        .prepare("SELECT DISTINCT event_id, physics FROM driver_awards WHERE awarded_by = 'auto' AND name_key = ?")
        .bind(key)
        .all<{ event_id: string; physics: string }>()
    ).results,
  );
  if (!rows || rows.length === 0) return 0;
  return invalidateAutoWeeklyAwards(
    db,
    rows.map((r) => ({ event: r.event_id, physics: r.physics, nameKey: key })),
    { excludeRemovedFromLaps: true },
  );
}

/**
 * A driver's new name takes their awards with it (board.ts renameDriver). Where the new name already holds the same
 * award, the old row goes. A database without migration 0008 has none to move.
 */
export async function moveDriverAwards(db: D1Database, fromKey: string, toKey: string, toName?: string): Promise<void> {
  await orNull(async () => {
    if (fromKey === toKey) {
      if (toName) await db.prepare("UPDATE driver_awards SET driver_name = ? WHERE name_key = ?").bind(toName, toKey).run();
      return;
    }
    await db.batch([
      toName
        ? db.prepare("UPDATE OR IGNORE driver_awards SET name_key = ?, driver_name = ? WHERE name_key = ?").bind(toKey, toName, fromKey)
        : db.prepare("UPDATE OR IGNORE driver_awards SET name_key = ? WHERE name_key = ?").bind(toKey, fromKey),
      db.prepare("DELETE FROM driver_awards WHERE name_key = ?").bind(fromKey),
    ]);
  });
  // The shared records and podiums that name the driver name them as they were
  await forgetSharedRows(db, [fromKey, toKey]);
}
