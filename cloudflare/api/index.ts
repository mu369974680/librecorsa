/**
 * librecorsa.org's online API, served by the site Worker under /api (cloudflare/worker.js):
 *   GET /api/config               which online features this deployment has switched on
 *   GET /api/rooms/<CODE>         WebSocket to a private room's server (room.ts)
 *   POST /api/laps, GET /api/laps, GET /api/laps/<id>   the lap boards (board.ts)
 *   POST /api/drivers/rename                           a driver's new name, their laps with it (board.ts)
 *   POST /api/drivers/lookup                           the driver name and code held by a driver key (board.ts)
 *   GET /api/races/next, /api/races/<n>                 WebSocket to a scheduled race's server (race.ts)
 *   GET /api/races/waiting                              who is waiting for the next race (race.ts, read only)
 *   POST /api/usage               one stretch of driving for the anonymous daily totals (usage.ts)
 *   GET /api/admin/stats          the owner's numbers, with the admin key as `Authorization: Bearer <key>` (admin.ts)
 *   GET /api/admin/cloudflare     Cloudflare's numbers for the site, the same way, once an analytics token is set (analytics.ts)
 *   GET/POST /api/admin/awards, DELETE /api/admin/awards/<id>  driver badges given by hand (awards.ts, admin.ts)
 *   GET /api/admin/bans, POST/DELETE /api/admin/bans/<name>     drivers barred from the boards, their laps deleted (admin.ts)
 *   GET /api/admin/incidents, GET/POST /api/admin/incidents/<race>/<n>   online race control's incidents, the owner's
 *                                 review of them (steward-log.ts)
 *   POST /api/reports             a player's report of another driver, with a clip (reports.ts)
 *   GET /api/admin/reports, GET/POST /api/admin/reports/<id>   the reports, the owner's decision on each (reports.ts)
 *   GET /api/hall-of-fame, GET /api/badges                     weekly challenge podiums (V1 & V2) and driver badges (awards.ts)
 *   GET /api/races/results, GET /api/drivers/record     the open races' results (results.ts)
 *   GET /api/drivers/profile                            a driver's best laps, ranks and rating across circuits (profile.ts)
 *   GET /api/stats, GET /api/stats/circuit              tabs in view and drivers to date; a circuit's laps and drivers (stats.ts)
 *   GET /api/stats/popular, GET /api/stats/totals      the most-driven circuits and cars; hours, laps and countries to date (stats.ts)
 *   GET /api/stats/public                              public aggregate stats for /stats (stats.ts)
 *   GET /api/live                 WebSocket from a tab with the game open, for the live count (presence.ts)
 *   POST /api/live                a heartbeat from a tab with the game in view (the game before the socket)
 *   POST /api/support/webhook, POST /api/support/code, GET /api/support/progress   supporters: Buy Me a Coffee's
 *                                 webhook, a driver's code for their message, the month's total (support.ts)
 *   POST /api/support/credit, GET /api/support/credits  thanked by name in the credits, and the names (support.ts)
 *   POST /api/support/press       one Donate press, counted per day and place (support.ts)
 *   POST/DELETE /api/admin/supporters[/<name>]          the Supporter badge given by hand (support.ts, admin key)
 *   GET /api/admin/support        the Donate presses per place (support.ts, admin key)
 *   /api/auth/*, /api/account/*   optional player accounts: sign-in, devices, the cloud save (accounts/)
 *   POST /api/careers, GET /api/careers, GET /api/careers/<id>   the career board, behind ONLINE_CAREERS (career-board.ts)
 *   DELETE /api/admin/careers/<name>[/<id>]            a driver's careers off the career board (career-board.ts)
 * Every feature is optional: with its binding missing or its switch off (wrangler.jsonc `vars`), the config says
 * so and the game falls back to what works without a server.
 *
 * Workers caching is on (for the site's large files), so every answer says no-store, except a few that are the same
 * for everyone who asks and are read on every view of the home page or the title screen: a board's page without a
 * driver's name, and the totals. Those are kept for half a minute or a minute (SHARED_ANSWER_S), at the edge and in
 * the browser, so a crowd on the home page reads the database about once a minute, not once a visit. The usage
 * totals' public side scans the daily totals, so it is kept an hour (totals) or six hours (popular), and takes no
 * query string: every reader shares the one copy at the edge.
 */
import { DEFAULT_RACE_SLOT_S, nextRaceSlot, RACE_SCHEDULE_VERSION, raceSlot } from "../../src/lib/net/race-schedule";
import { racesFrom, type ScheduledRace } from "../../src/lib/net/race-rotation";
import { MAX_RACE_SPLITS, PAIR_HEADER, raceObjectName, SPILL_HEADER, SPILL_STATUS } from "../../src/lib/net/race-splits";
import { PROTOCOL_VERSION } from "../../src/lib/net/wire";
import { publicPair } from "./race";
import { challengeProblem } from "../../src/lib/net/weekly-challenge";
import { boardDeps, driverNameKey, ghostOf, listLaps, lookupDriver, pruneLapPosts, renameDriver, submitLap } from "./board";
import { driverRecord, listRaceResults } from "./results";
import { driverProfile } from "./profile";
import { ROOM_CODE_RE } from "./room";
import { adminBanDriver, adminClearDriverLaps, adminDeleteLap, adminGrantAward, adminKeyMatches, adminLiftBan, adminListAwards, adminListBans, adminRevokeAward, adminStats, statsDays } from "./admin";
import { hallOfFame, listBadges, parseBadgeNames, parseCreatorKeyHashes } from "./awards";
import { adminIncident, adminListIncidents, adminReviewIncident } from "./steward-log";
import { adminListReports, adminReport, adminResolveReport, submitReport } from "./reports";
import { analyticsConfigured, cloudflareStats } from "./analytics";
import { turnConfigured } from "./turn";
import { recordUsage, rollUpUsage } from "./usage";
import { adminLinkSupporter, adminSupportReach, handleWebhook, recordSupportPress, setSupporterCredit, supporterCode, supporterCredits, supportProgress } from "./support";
import { circuitStats, driversToDate, popularRanks, publicStats, siteTotals } from "./stats";
import { sharedRows } from "./shared-answers";
import { summarizeUsage } from "./usage-summary";
import { accountProviders, accountsOn, handleAccounts, isAccountsPath, type AccountsDeps } from "./accounts";
import { adminClearDriverCareers, adminDeleteCareer, careerDetail, listCareers, submitCareer } from "./career-board";
import type { AccountProvider } from "../../src/lib/account/api-types";
import type { DurableObjectNamespace, Env, RateLimit } from "./types";

export { RaceServer } from "./race";
export { RoomServer } from "./room";
export { PresenceCounter } from "./presence";

const on = (value: string | undefined): boolean => value === "on";

/** Seconds between scheduled races: RACE_SLOT_S, else every 15 minutes */
export function raceSlotSeconds(env: Env): number {
  const s = Number(env.RACE_SLOT_S);
  return Number.isInteger(s) && s >= 30 && s <= 86_400 ? s : DEFAULT_RACE_SLOT_S;
}

/** What the game may use online, as the Worker is configured right now */
export function onlineConfig(env: Env): {
  rooms: boolean;
  relay: boolean;
  races: boolean;
  board: boolean;
  raceSlotS: number;
  usage: boolean;
  live: boolean;
  /** Player accounts, and the ways in offered (src/lib/account/api-types.ts AccountsConfig) */
  accounts: boolean;
  accountProviders: AccountProvider[];
  /** The career board (career-board.ts): its own switch, on the lap boards' names and database */
  careerBoard: boolean;
} {
  return {
    rooms: on(env.ONLINE_ROOMS) && Boolean(env.ROOMS),
    relay: on(env.ONLINE_ROOMS) && Boolean(env.ROOMS) && turnConfigured(env),
    races: on(env.ONLINE_RACES) && Boolean(env.RACES),
    board: on(env.ONLINE_BOARD) && Boolean(env.BOARD_DB) && Boolean(env.GHOSTS),
    raceSlotS: raceSlotSeconds(env),
    usage: on(env.ONLINE_USAGE) && Boolean(env.BOARD_DB),
    live: on(env.ONLINE_LIVE) && Boolean(env.PRESENCE),
    accounts: accountsOn(env),
    accountProviders: accountProviders(env),
    careerBoard: on(env.ONLINE_CAREERS) && on(env.ONLINE_BOARD) && Boolean(env.BOARD_DB),
  };
}

/** The one object that counts the tabs (presence.ts) */
const presenceOf = (ns: DurableObjectNamespace) => ns.get(ns.idFromName("live"));

/** Tabs on /play in view now; null when the count can't be read */
async function liveCount(ns: DurableObjectNamespace, url: URL): Promise<number | null> {
  try {
    const res = await presenceOf(ns).fetch(new Request(new URL("/api/live", url), { method: "GET" }));
    const seen = (await res.json().catch(() => null)) as { live?: unknown } | null;
    return typeof seen?.live === "number" && Number.isInteger(seen.live) && seen.live >= 0 ? seen.live : null;
  } catch {
    return null;
  }
}

/**
 * The App Store app's origin: the iPhone, iPad and Mac app runs the game at librecorsa://app
 * (apple/LibreCorsa/GameServer.swift). It passes its HTTP calls on with the site's own Origin, but a WebSocket can't go
 * that way, so it opens its sockets here (NEXT_PUBLIC_ONLINE_SOCKET_BASE) with its own. No browser page can claim it.
 */
const APP_ORIGINS: readonly string[] = ["librecorsa://app"];

/**
 * The request's Origin when it may call the API: the site itself, the App Store app, or a development origin from
 * DEV_ORIGINS
 */
function allowedOrigin(request: Request, url: URL, env: Env): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  if (origin === url.origin || APP_ORIGINS.includes(origin)) return origin;
  const extra = (env.DEV_ORIGINS ?? "").split(",").map((o) => o.trim());
  return extra.includes(origin) ? origin : null;
}

/**
 * How long the answers anyone may share are kept, in the browser and in Workers caching at the edge (seconds): the
 * home page and the title screen read them on every view, and none of them is about the one asking
 */
export const SHARED_ANSWER_S = {
  careers: 30,
  career: 60,
  board: 60,
  circuit: 120,
  stats: 30,
  hallOfFame: 120,
  badges: 120,
  profile: 60,
  record: 60,
  raceResults: 60,
  raceWaiting: 10,
  ghost: 86_400,
  popular: 21_600,
  totals: 3600,
  publicStats: 3600,
  supportProgress: 300,
  supportCredits: 600,
} as const;

function headersFor(origin: string | null, sharedForS = 0, edgeSharedForS = sharedForS): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": sharedForS > 0 ? `public, max-age=${sharedForS}` : "no-store",
    Vary: "Origin",
    // Raw answers stay out of search results, though other sites link to them (a guide site's lap tables do)
    "X-Robots-Tag": "noindex",
  };
  if (edgeSharedForS > 0) headers["Cloudflare-CDN-Cache-Control"] = `public, max-age=${edgeSharedForS}`;
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

/** Minimal Cache API surface used for Worker-level edge caching (Cloudflare `caches.default`, or a stand-in in tests) */
export interface SharedEdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/** Concurrent cold-cache reads for the same canonical key coalesce into one D1/DO read per isolate */
const sharedInFlight = new Map<string, Promise<{ status: number; text: string }>>();

function defaultEdgeCache(): SharedEdgeCache | undefined {
  if (typeof caches === "undefined") return undefined;
  return (caches as unknown as { default?: SharedEdgeCache }).default;
}

/**
 * Serve a shared JSON answer through Cloudflare's Cache API (`caches.default`) and in-isolate single-flight
 * coalescing. Only 200 responses are cached (errors stay `no-store`). Keyed on a canonical internal URL so client
 * headers (`Cache-Control: no-cache`, `Pragma: no-cache`, cookies, Origin variations, junk query params) cannot bust
 * the cache or amplify D1/DO reads.
 */
async function cachedSharedAnswer(
  cacheKey: string,
  sharedForS: number,
  origin: string | null,
  compute: () => Promise<{ status: number; body: unknown }>,
  edgeCache: SharedEdgeCache | undefined = defaultEdgeCache(),
  responseSharedForS = sharedForS,
): Promise<Response> {
  const keyReq = new Request(cacheKey, { method: "GET" });
  if (edgeCache) {
    try {
      const hit = await edgeCache.match(keyReq);
      if (hit) {
        const text = await hit.text();
        return new Response(text, {
          status: 200,
          headers: { ...headersFor(origin, responseSharedForS, sharedForS), "Content-Type": "application/json; charset=utf-8" },
        });
      }
    } catch {
      // Fall through to compute if the cache store is unavailable
    }
  }
  let pending = sharedInFlight.get(cacheKey);
  if (!pending) {
    pending = compute()
      .then(async (answer) => {
        const text = JSON.stringify(answer.body);
        if (answer.status === 200 && edgeCache) {
          try {
            await edgeCache.put(
              keyReq,
              new Response(text, {
                status: 200,
                headers: {
                  "Content-Type": "application/json; charset=utf-8",
                  "Cache-Control": `public, max-age=${sharedForS}`,
                },
              }),
            );
          } catch {
            // Best-effort cache write
          }
        }
        return { status: answer.status, text };
      })
      .finally(() => {
        sharedInFlight.delete(cacheKey);
      });
    sharedInFlight.set(cacheKey, pending);
  }
  const done = await pending;
  const browserS = done.status === 200 ? responseSharedForS : 0;
  const edgeS = done.status === 200 ? sharedForS : 0;
  return new Response(done.text, {
    status: done.status,
    headers: { ...headersFor(origin, browserS, edgeS), "Content-Type": "application/json; charset=utf-8" },
  });
}

async function cachedSharedJson(
  cacheKey: string,
  sharedForS: number,
  origin: string | null,
  compute: () => Promise<unknown>,
  edgeCache: SharedEdgeCache | undefined = defaultEdgeCache(),
): Promise<Response> {
  return cachedSharedAnswer(cacheKey, sharedForS, origin, async () => ({ status: 200, body: await compute() }), edgeCache);
}

/** Canonical cache key from an explicit allowlist of query parameters (prevents cache-busting via junk query params) */
function canonicalKey(prefix: string, q: URLSearchParams, allowed: readonly string[]): string {
  const out = new URLSearchParams();
  for (const name of allowed) {
    const v = q.get(name);
    if (v !== null && v !== "") out.set(name, v);
  }
  const qs = out.toString();
  return qs ? `https://stats-cache.internal${prefix}?${qs}` : `https://stats-cache.internal${prefix}`;
}

/** A JSON answer; `sharedForS` lets a successful one be kept for that long (an error never is) */
export function json(body: unknown, status: number, origin: string | null, sharedForS = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headersFor(origin, status === 200 ? sharedForS : 0), "Content-Type": "application/json; charset=utf-8" },
  });
}

/** The answer to any path the API doesn't serve, and to the admin routes without the right key or with a fault */
const notFound = (origin: string | null): Response => json({ ok: false, error: "Not found" }, 404, origin);
/** Past ADMIN_LIMIT: the same answer on an admin route and on any unknown path */
const tooMany = (origin: string | null): Response => json({ ok: false, error: "Too many requests" }, 429, origin);
/**
 * A read of the owner's numbers that failed after the right key (the database busy, most often): only the key gets
 * here, so saying so tells a guesser nothing, and the page no longer reads a busy database as a wrong key
 */
const busy = (origin: string | null): Response => json({ ok: false, error: "Busy" }, 503, origin);

/**
 * True when this address is past `limit` (a Workers rate-limit binding); without the binding nothing is limited.
 * `prefix` counts the address apart on a shared binding (the career board's sends on BOARD_LIMIT, as reports do)
 */
async function overLimit(limit: RateLimit | undefined, request: Request, prefix = ""): Promise<boolean> {
  if (!limit) return false;
  const { success } = await limit.limit({ key: `${prefix}${request.headers.get("CF-Connecting-IP") ?? "unknown"}` });
  return !success;
}

/** The admin key a request carries: `Authorization: Bearer <key>` (a header Cloudflare's logs redact), else null */
export function bearerKey(request: Request): string | null {
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "");
  return m ? m[1] : null;
}

/** How many races a look at the schedule names: the next one and the two after */
export const UPCOMING_RACES = 3;

/**
 * The next scheduled races and who is waiting for the first: a read of its server, no socket. Each race with its
 * circuit, car and laps, as the server will run it (the first one's from its server once someone asked for it), and
 * the server's clock (`now`), so a device whose clock is off still counts down to the right moment. With splits open
 * (race-splits.ts), `waiting` counts every split, `splits` has each one's count and `seats` what one seats
 */
export async function raceWaiting(
  races: DurableObjectNamespace,
  slotS: number,
  url: URL,
  nowMs: number,
): Promise<{
  now: number;
  startsMs: number;
  waiting: number;
  names: string[];
  seats?: number;
  splits: number[];
  races: (ReturnType<typeof publicPair> & { index: number; startsMs: number })[];
}> {
  const slot = nextRaceSlot(nowMs, slotS);
  const to = new URL(url.toString());
  to.search = "";
  to.searchParams.set("peek", "1");
  type Peek = { waiting?: unknown; names?: unknown; race?: ScheduledRace; seats?: unknown; spilled?: unknown } | null;
  const peekSplit = async (split: number): Promise<Peek> => {
    const res = await races.get(races.idFromName(raceObjectName(slotS, slot.index, split))).fetch(new Request(to));
    return (await res.json().catch(() => null)) as Peek;
  };
  const seen = await peekSplit(1);
  const countOf = (p: Peek) => (typeof p?.waiting === "number" ? p.waiting : 0);
  const splits = [countOf(seen)];
  // The splits a full one opened, in turn (a split that never spilled has none after it)
  for (let last = seen; last?.spilled === true && splits.length < MAX_RACE_SPLITS; ) {
    last = await peekSplit(splits.length + 1);
    splits.push(countOf(last));
  }
  const waiting = splits.reduce((a, b) => a + b, 0);
  const names = Array.isArray(seen?.names) ? seen.names.filter((n): n is string => typeof n === "string") : [];
  const seats = typeof seen?.seats === "number" ? seen.seats : undefined;
  const upcoming = racesFrom(slot.index, UPCOMING_RACES, slotS);
  // The next race's own server has the last word on its pair once it has one
  if (seen?.race && typeof seen.race === "object" && seen.race.index === slot.index) upcoming[0] = seen.race;
  return {
    now: nowMs,
    startsMs: slot.startsMs,
    waiting,
    names,
    ...(seats !== undefined ? { seats } : {}),
    splits,
    races: upcoming.map((r) => ({ index: r.index, startsMs: r.startsMs, ...publicPair(r) })),
  };
}

/**
 * A race socket into its split (race-splits.ts): Split 1 first; a full split (or a spilled one that doesn't know a car
 * getting back into a race under way) answers SPILL_STATUS without taking it, and the next split is asked, with the
 * race's pair as Split 1 has it. The last split is asked without `spill`, so a race full to the last refuses as ever
 */
export async function routeRaceSocket(races: DurableObjectNamespace, request: Request, slotS: number, index: number): Promise<Response> {
  let pair: string | null = null;
  for (let split = 1; ; split++) {
    const to = new URL(request.url);
    to.searchParams.set("slot", String(index));
    to.searchParams.set("slotS", String(slotS));
    // Set here only, never the caller's
    to.searchParams.delete("split");
    to.searchParams.delete("spill");
    if (split > 1) to.searchParams.set("split", String(split));
    if (split < MAX_RACE_SPLITS) to.searchParams.set("spill", "1");
    const forward = new Request(to, request);
    forward.headers.delete(PAIR_HEADER);
    if (split > 1 && pair) forward.headers.set(PAIR_HEADER, pair);
    const res = await races.get(races.idFromName(raceObjectName(slotS, index, split))).fetch(forward);
    if (split >= MAX_RACE_SPLITS || res.status !== SPILL_STATUS || res.headers.get(SPILL_HEADER) !== "1") return res;
    pair = res.headers.get(PAIR_HEADER) ?? pair;
  }
}

/**
 * The Worker's hourly cron (wrangler.jsonc `triggers`): rolls up waiting usage reports into `usage_extra` (usage.ts),
 * fills the usage summaries' finished days and trims old raw usage rows (usage-summary.ts), and prunes expired `lap_posts` and aged `steward_incidents` off the request hot paths. Nothing to do without D1.
 */
const INCIDENT_RETENTION_MS = 60 * 86_400_000;

export async function handleScheduled(env: Env, nowMs = Date.now()): Promise<void> {
  if (!env.BOARD_DB) return;
  try {
    await rollUpUsage(env.BOARD_DB);
  } catch (err) {
    console.error("usage roll-up", err);
  }
  try {
    // After the roll-up, so the day's rows are all in when a finished day is summarized
    await summarizeUsage(env.BOARD_DB, nowMs);
  } catch (err) {
    console.error("usage summaries", err);
  }
  try {
    await pruneLapPosts(env.BOARD_DB, nowMs);
  } catch (err) {
    if (!/no such table/i.test(String(err))) console.error("lap_posts prune", err);
  }
  try {
    await env.BOARD_DB.prepare("DELETE FROM steward_incidents WHERE created_ms < ?").bind(nowMs - INCIDENT_RETENTION_MS).run();
  } catch (err) {
    if (!/no such table/i.test(String(err))) console.error("steward_incidents prune", err);
  }
}

/** Stand-ins for the checks (scripts/verify/verify-accounts.ts, verify-board-stats.ts): outbound fetch, clock, cache */
export interface ApiInjections {
  accounts?: Partial<AccountsDeps>;
  statsCache?: SharedEdgeCache;
}

export async function handleApi(request: Request, env: Env, url: URL, inject: ApiInjections = {}): Promise<Response> {
  const origin = allowedOrigin(request, url, env);
  // A browser on another site gets no answer it can read, and no socket
  const foreign = request.headers.has("Origin") && origin === null;
  const path = url.pathname.replace(/\/+$/, "");
  // Player accounts (accounts/): their own answers, preflights included (a development origin sends its cookies)
  if (!foreign && isAccountsPath(path)) {
    const answer = await handleAccounts(request, env, url, path, origin, inject.accounts);
    if (answer) return answer;
  }
  if (request.method === "OPTIONS") return new Response(null, { status: foreign ? 403 : 204, headers: headersFor(origin) });
  if (foreign) return json({ ok: false, error: "Origin not allowed" }, 403, null);

  const config = onlineConfig(env);

  if (path === "/api/config" && request.method === "GET") {
    return new Response(JSON.stringify(config), {
      status: 200,
      headers: { ...headersFor(origin, 0, 60), "Content-Type": "application/json; charset=utf-8" },
    });
  }

  const room = /^\/api\/rooms\/([^/]+)$/.exec(path);
  if (room && request.method === "GET") {
    const code = room[1].toUpperCase();
    if (!config.rooms || !env.ROOMS) return json({ ok: false, error: "Rooms are off" }, 404, origin);
    if (!ROOM_CODE_RE.test(code)) return json({ ok: false, error: "Bad room code" }, 400, origin);
    if (env.ROOM_LIMIT) {
      const { success } = await env.ROOM_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (!success) return json({ ok: false, error: "Too many tries, wait a minute" }, 429, origin);
    }
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
  }

  // Who is waiting for the next race, for the Races card of anyone not in it yet: edge-cached briefly per slot so
  // hundreds of polling tabs wake the RaceServer DO at most once per SHARED_ANSWER_S.raceWaiting, with live `now`
  // stamped per response so every client's countdown offset stays exact
  if (path === "/api/races/waiting" && request.method === "GET") {
    if (!config.races || !env.RACES) return json({ ok: false, error: "Scheduled races are off" }, 404, origin);
    const nowMs = Date.now();
    const slot = nextRaceSlot(nowMs, config.raceSlotS);
    const cacheKey = `https://stats-cache.internal/api/races/waiting?s=${config.raceSlotS}&i=${slot.index}`;
    const res = await cachedSharedJson(
      cacheKey,
      SHARED_ANSWER_S.raceWaiting,
      origin,
      async () => {
        const waiting = await raceWaiting(env.RACES!, config.raceSlotS, url, Date.now());
        return { ok: true, ...waiting };
      },
      inject.statsCache,
    );
    const body = (await res.json()) as Record<string, unknown>;
    return json({ ...body, now: Date.now() }, 200, origin);
  }

  const race = /^\/api\/races\/(next|\d{1,12})$/.exec(path);
  if (race && request.method === "GET") {
    if (!config.races || !env.RACES) return json({ ok: false, error: "Scheduled races are off" }, 404, origin);
    if (env.ROOM_LIMIT) {
      const { success } = await env.ROOM_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (!success) return json({ ok: false, error: "Too many tries, wait a minute" }, 429, origin);
    }
    // A game of another version, or one on the old schedule (20-minute slots, the week's pair from its own clock), is
    // told to reload by a race server, whichever race it asked for: never sent into a race it would show as another
    if (url.searchParams.get("v") !== String(PROTOCOL_VERSION) || url.searchParams.get("sched") !== String(RACE_SCHEDULE_VERSION)) {
      return env.RACES.get(env.RACES.idFromName("race-update")).fetch(new Request(url, request));
    }
    // The slot comes from this clock, never the caller's: the next race, or one under way to get back into
    const nowMs = Date.now();
    const slot = race[1] === "next" ? nextRaceSlot(nowMs, config.raceSlotS) : raceSlot(Number(race[1]), config.raceSlotS);
    if (slot.startsMs > nowMs + config.raceSlotS * 1000 + 60_000 || slot.startsMs < nowMs - 3 * 3_600_000) {
      return json({ ok: false, error: "No such race" }, 404, origin);
    }
    return routeRaceSocket(env.RACES, request, config.raceSlotS, slot.index);
  }

  // The open races' results (results.ts), on the lap boards' database
  if ((path === "/api/races/results" || path === "/api/drivers/record") && request.method === "GET") {
    if (!config.races || !env.BOARD_DB) return json({ ok: false, error: "Race results are off" }, 404, origin);
    const db = env.BOARD_DB;
    try {
      if (path === "/api/races/results") {
        const week = url.searchParams.get("week") ?? "";
        const cacheKey = `https://stats-cache.internal/api/races/results?week=${encodeURIComponent(week)}`;
        // Edge-cached for SHARED_ANSWER_S.raceResults (matching D1's WEEK_RESULTS_MS); browser stays no-store so a
        // player refreshing right after a race doesn't stick on their local browser cache
        return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.raceResults, origin, () => listRaceResults(db, url), inject.statsCache, 0);
      }
      const nameKey = driverNameKey((url.searchParams.get("name") ?? "").slice(0, 64));
      if (!nameKey) return json({ ok: false, error: "name is required" }, 400, origin);
      const cacheKey = `https://stats-cache.internal/api/drivers/record?name=${encodeURIComponent(nameKey)}`;
      return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.record, origin, () => driverRecord(db, url), inject.statsCache, 0);
    } catch (err) {
      console.error("race results", err);
      return json({ ok: false, error: "The race results had a problem. Try again in a moment" }, 500, origin);
    }
  }

  // A driver's cross-circuit lap profile and rating (profile.ts), on the lap boards' database
  if (path === "/api/drivers/profile" && request.method === "GET") {
    if (!config.board || !env.BOARD_DB) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    if (await overLimit(env.PROFILE_LIMIT, request)) {
      return json({ ok: false, error: "Too many profile requests, try again shortly" }, 429, origin);
    }
    const db = env.BOARD_DB;
    const rawName = url.searchParams.get("name") ?? "";
    const nameKey = rawName.length <= 64 ? driverNameKey(rawName) : "";
    if (!nameKey) {
      try {
        const answer = await driverProfile(db, url);
        return json(answer.body, answer.status, origin, SHARED_ANSWER_S.profile);
      } catch (err) {
        console.error("driver profile", err);
        return json({ ok: false, error: "The driver profile could not be read" }, 500, origin);
      }
    }
    try {
      const cacheKey = `https://stats-cache.internal/api/drivers/profile?name=${encodeURIComponent(nameKey)}`;
      return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.profile, origin, () => driverProfile(db, url), inject.statsCache);
    } catch (err) {
      console.error("driver profile", err);
      return json({ ok: false, error: "The driver profile could not be read" }, 500, origin);
    }
  }

  // The weekly challenge's Hall of Fame and driver badges (awards.ts), on the lap boards' database
  if (path === "/api/hall-of-fame" && request.method === "GET") {
    if (!config.board || !env.BOARD_DB) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    const db = env.BOARD_DB;
    try {
      return await cachedSharedAnswer(
        "https://stats-cache.internal/api/hall-of-fame",
        SHARED_ANSWER_S.hallOfFame,
        origin,
        () => hallOfFame(db, Date.now()),
        inject.statsCache,
      );
    } catch (err) {
      console.error("hall of fame", err);
      return json({ ok: false, error: "The Hall of Fame could not be read" }, 500, origin);
    }
  }
  if (path === "/api/badges" && request.method === "GET") {
    if (!config.board || !env.BOARD_DB) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    if (await overLimit(env.BADGES_LIMIT, request)) {
      return json({ ok: false, error: "Too many badge requests, try again shortly" }, 429, origin);
    }
    const db = env.BOARD_DB;
    const keys = parseBadgeNames(url.searchParams.get("names"));
    if (keys === null) {
      const answer = await listBadges(db, url, Date.now(), parseCreatorKeyHashes(env.CREATOR_KEY_HASH));
      return json(answer.body, answer.status, origin);
    }
    try {
      const cacheKey = `https://stats-cache.internal/api/badges?names=${encodeURIComponent(keys.join(","))}`;
      return await cachedSharedAnswer(
        cacheKey,
        SHARED_ANSWER_S.badges,
        origin,
        () => listBadges(db, url, Date.now(), parseCreatorKeyHashes(env.CREATOR_KEY_HASH)),
        inject.statsCache,
      );
    } catch (err) {
      console.error("badges", err);
      return json({ ok: false, error: "The badges could not be read" }, 500, origin);
    }
  }

  // The boards' totals: a circuit's laps and drivers, and the drivers to date (stats.ts)
  if (path === "/api/stats/circuit" && request.method === "GET") {
    if (!config.board || !env.BOARD_DB) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    if (await overLimit(env.STATS_LIMIT, request)) return tooMany(origin);
    const db = env.BOARD_DB;
    try {
      const cacheKey = canonicalKey("/api/stats/circuit", url.searchParams, ["track", "vehicle", "physics", "version", "realism"]);
      return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.circuit, origin, () => circuitStats(db, url), inject.statsCache);
    } catch (err) {
      console.error("circuit stats", err);
      return json({ ok: false, error: "The totals could not be read" }, 500, origin);
    }
  }
  // The title screen's line: tabs in view now (presence.ts) and drivers to date; either may be off, never both
  if (path === "/api/stats" && request.method === "GET") {
    const boardOn = config.board && env.BOARD_DB;
    const liveOn = config.live && env.PRESENCE;
    if (!boardOn && !liveOn) return json({ ok: false, error: "The lap boards and the live count are off" }, 404, origin);
    if (await overLimit(env.STATS_LIMIT, request)) return tooMany(origin);
    try {
      return await cachedSharedJson(
        `https://stats-cache.internal/api/stats?b=${boardOn ? 1 : 0}&l=${liveOn ? 1 : 0}`,
        SHARED_ANSWER_S.stats,
        origin,
        async () => {
          const [drivers, live] = await Promise.all([
            boardOn && env.BOARD_DB ? driversToDate(env.BOARD_DB) : null,
            liveOn && env.PRESENCE ? liveCount(env.PRESENCE, url) : null,
          ]);
          return { ok: true, drivers, live };
        },
        inject.statsCache,
      );
    } catch (err) {
      console.error("stats", err);
      return json({ ok: false, error: "The totals could not be read" }, 500, origin);
    }
  }

  // The usage totals' public side (stats.ts): one field at a time over a whole range, kept for a while because a
  // month's ranks and the totals to date barely move from one hour to the next, and each read scans the totals. A
  // query string would make a copy of its own at the edge, and a read of the database each: none is taken. Backed by
  // STATS_LIMIT, Cloudflare's Cache API (immune to client no-cache headers) and in-isolate single-flight coalescing.
  if ((path === "/api/stats/popular" || path === "/api/stats/totals" || path === "/api/stats/public") && request.method === "GET") {
    if (!config.usage || !env.BOARD_DB) return json({ ok: false, error: "The usage totals are off" }, 404, origin);
    if (url.search) return json({ ok: false, error: "No query string here" }, 400, origin);
    if (await overLimit(env.STATS_LIMIT, request)) return tooMany(origin);
    const db = env.BOARD_DB;
    // The ranks and the totals: behind the edge copy, one worked out for every place at once (shared-answers.ts).
    // Cloudflare keeps an edge copy per data centre, so each of the 70-200 that missed a day scanned every usage row
    // again (~1M, Dec 2026)
    const keptForAll = async <T,>(key: string, forS: number, compute: () => Promise<T>): Promise<T> => {
      const nowMs = Date.now();
      const [answer] = await sharedRows(db, key, nowMs, forS * 1000, async () => [await compute()]);
      return answer;
    };
    try {
      if (path === "/api/stats/popular") {
        return await cachedSharedJson(
          "https://stats-cache.internal/api/stats/popular",
          SHARED_ANSWER_S.popular,
          origin,
          async () => ({ ok: true, ...(await keptForAll("stats-popular:1", SHARED_ANSWER_S.popular, () => popularRanks(db, Date.now()))) }),
          inject.statsCache,
        );
      }
      if (path === "/api/stats/public") {
        return await cachedSharedJson(
          `https://stats-cache.internal/api/stats/public?b=${config.board ? 1 : 0}&r=${config.races ? 1 : 0}`,
          SHARED_ANSWER_S.publicStats,
          origin,
          async () => ({ ok: true, ...(await publicStats(db, Date.now(), { withBoards: config.board, withRaces: config.races })) }),
          inject.statsCache,
        );
      }
      return await cachedSharedJson(
        `https://stats-cache.internal/api/stats/totals?b=${config.board ? 1 : 0}`,
        SHARED_ANSWER_S.totals,
        origin,
        async () => ({ ok: true, ...(await keptForAll(`stats-totals:1:${config.board ? 1 : 0}`, SHARED_ANSWER_S.totals, () => siteTotals(db, config.board))) }),
        inject.statsCache,
      );
    } catch (err) {
      console.error("usage totals", err);
      return json({ ok: false, error: "The totals could not be read" }, 500, origin);
    }
  }

  // A tab's connection for the live count (src/lib/net/live-heartbeat.ts): one request for as long as the tab is open,
  // pinged while it is in view (presence.ts). The object reads nothing from the request but that it is a WebSocket
  if (path === "/api/live" && request.method === "GET") {
    if (!config.live || !env.PRESENCE) return json({ ok: false, error: "The live count is off" }, 404, origin);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ ok: false, error: "Expected a WebSocket" }, 426, origin);
    if (await overLimit(env.LIVE_LIMIT, request)) return json({ ok: false, error: "Too many connections" }, 429, origin);
    try {
      return await presenceOf(env.PRESENCE).fetch(request);
    } catch (err) {
      console.error("live", err);
      return json({ ok: false, error: "Not counted" }, 500, origin);
    }
  }

  // A heartbeat from a tab with the game in view, from the game before the connection: no body, nothing about who sent it
  if (path === "/api/live" && request.method === "POST") {
    if (!config.live || !env.PRESENCE) return json({ ok: false, error: "The live count is off" }, 404, origin);
    if (env.LIVE_LIMIT) {
      const { success } = await env.LIVE_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (!success) return json({ ok: false, error: "Too many heartbeats" }, 429, origin);
    }
    try {
      await presenceOf(env.PRESENCE).fetch(new Request(new URL("/api/live", url), { method: "POST" }));
      return new Response(null, { status: 204, headers: headersFor(origin) });
    } catch (err) {
      console.error("live", err);
      return json({ ok: false, error: "Not counted" }, 500, origin);
    }
  }

  // Supporters (support.ts): Buy Me a Coffee's webhook, server to server (no Origin), checked by its signature alone
  if (path === "/api/support/webhook" && request.method === "POST") {
    if (!env.BOARD_DB || !env.BMC_WEBHOOK_SECRET) return json({ ok: false, error: "Supporters are off" }, 404, origin);
    try {
      const answer = await handleWebhook({ db: env.BOARD_DB, secret: env.BMC_WEBHOOK_SECRET, now: Date.now }, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      // A 500 has Buy Me a Coffee send the event again later
      console.error("support webhook failed:", err instanceof Error ? err.message : "error");
      return json({ ok: false, error: "Not taken, send it again" }, 500, origin);
    }
  }
  if (path === "/api/support/code" && request.method === "POST") {
    if (!env.BOARD_DB || !env.BMC_WEBHOOK_SECRET) return json({ ok: false, error: "Supporters are off" }, 404, origin);
    if (await overLimit(env.BOARD_LIMIT, request)) return json({ ok: false, error: "Too many requests, try again later" }, 429, origin);
    try {
      const answer = await supporterCode({ db: env.BOARD_DB, now: Date.now }, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("supporter code", err);
      return json({ ok: false, error: "Couldn't read your code. Try again in a moment" }, 500, origin);
    }
  }
  if (path === "/api/support/progress" && request.method === "GET") {
    if (!env.BOARD_DB || !env.BMC_WEBHOOK_SECRET) return json({ ok: false, error: "Supporters are off" }, 404, origin);
    if (url.search) return json({ ok: false, error: "No query string here" }, 400, origin);
    if (await overLimit(env.STATS_LIMIT, request)) return tooMany(origin);
    const db = env.BOARD_DB;
    try {
      return await cachedSharedJson(
        "https://stats-cache.internal/api/support/progress",
        SHARED_ANSWER_S.supportProgress,
        origin,
        () => supportProgress(db, Date.now()),
        inject.statsCache,
      );
    } catch (err) {
      console.error("support progress", err);
      return json({ ok: false, error: "The total could not be read" }, 500, origin);
    }
  }
  if (path === "/api/support/credit" && request.method === "POST") {
    if (!env.BOARD_DB || !env.BMC_WEBHOOK_SECRET) return json({ ok: false, error: "Supporters are off" }, 404, origin);
    if (await overLimit(env.BOARD_LIMIT, request)) return json({ ok: false, error: "Too many requests, try again later" }, 429, origin);
    try {
      const answer = await setSupporterCredit({ db: env.BOARD_DB }, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("supporter credit", err);
      return json({ ok: false, error: "Couldn't save that. Try again in a moment" }, 500, origin);
    }
  }
  // The credits' names: the same for everyone, so kept like the month's total, and with no query string
  if (path === "/api/support/credits" && request.method === "GET") {
    if (!env.BOARD_DB || !env.BMC_WEBHOOK_SECRET) return json({ ok: false, error: "Supporters are off" }, 404, origin);
    if (url.search) return json({ ok: false, error: "No query string here" }, 400, origin);
    if (await overLimit(env.STATS_LIMIT, request)) return tooMany(origin);
    const db = env.BOARD_DB;
    try {
      return await cachedSharedJson(
        "https://stats-cache.internal/api/support/credits",
        SHARED_ANSWER_S.supportCredits,
        origin,
        () => supporterCredits(db),
        inject.statsCache,
      );
    } catch (err) {
      console.error("support credits", err);
      return json({ ok: false, error: "The names could not be read" }, 500, origin);
    }
  }
  // A Donate press, counted like the anonymous usage: off with it, and under its rate limit
  if (path === "/api/support/press" && request.method === "POST") {
    if (!config.usage || !env.BOARD_DB) return json({ ok: false, error: "The counter is off" }, 404, origin);
    if (env.USAGE_LIMIT) {
      const { success } = await env.USAGE_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (!success) return json({ ok: false, error: "Too many reports" }, 429, origin);
    }
    try {
      const answer = await recordSupportPress({ db: env.BOARD_DB, now: Date.now }, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("support press", err);
      return json({ ok: false, error: "Not counted" }, 500, origin);
    }
  }

  if (path === "/api/drivers/rename" && request.method === "POST") {
    const deps = config.board ? boardDeps(env, challengeProblem) : null;
    if (!deps) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    // A flood is turned away here, before the hourly count on the database (board.ts) is written to
    if (await overLimit(env.BOARD_LIMIT, request)) return json({ ok: false, error: "Too many changes, try again later" }, 429, origin);
    try {
      const answer = await renameDriver(deps, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("rename", err);
      return json({ ok: false, error: "The lap board had a problem. Try again in a moment" }, 500, origin);
    }
  }

  if (path === "/api/drivers/lookup" && request.method === "POST") {
    const deps = config.board ? boardDeps(env, challengeProblem) : null;
    if (!deps) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    if (await overLimit(env.BOARD_LIMIT, request)) return json({ ok: false, error: "Too many requests, try again later" }, 429, origin);
    try {
      const answer = await lookupDriver(deps, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("driver lookup", err);
      return json({ ok: false, error: "The lap board had a problem. Try again in a moment" }, 500, origin);
    }
  }

  if (path === "/api/laps" || path.startsWith("/api/laps/")) {
    // A weekly challenge's board takes this week's laps driven to its rules (src/lib/net/weekly-challenge.ts)
    const deps = config.board ? boardDeps(env, challengeProblem) : null;
    if (!deps) return json({ ok: false, error: "The lap boards are off" }, 404, origin);
    try {
      if (path === "/api/laps" && request.method === "POST") {
        if (await overLimit(env.BOARD_LIMIT, request)) {
          // Logged like the board's own refusals (board.ts submitLap): the lap itself is not read
          console.warn(JSON.stringify({ event: "lap_refused", status: 429, error: "Too many uploads, try again later" }));
          return json({ ok: false, error: "Too many uploads, try again later" }, 429, origin);
        }
        const answer = await submitLap(deps, request);
        return json(answer.body, answer.status, origin);
      }
      if (path === "/api/laps" && request.method === "GET") {
        // A page without a name is the same for everyone (home page, board browser): serve through Cloudflare's Cache
        // API and single-flight coalescing. One with a name says where that driver stands and must show a new lap at once.
        if (!url.searchParams.has("name")) {
          const cacheKey = canonicalKey("/api/laps", url.searchParams, [
            "track",
            "vehicle",
            "physics",
            "version",
            "event",
            "assists",
            "realism",
            "surface",
            "damage",
            "limit",
            "offset",
          ]);
          return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.board, origin, () => listLaps(deps, url), inject.statsCache);
        }
        const answer = await listLaps(deps, url);
        return json(answer.body, answer.status, origin, 0);
      }
      if (request.method === "GET") {
        const ghost = await ghostOf(deps, path.slice("/api/laps/".length));
        if (ghost === null) return json({ ok: false, error: "Not found" }, 404, origin);
        // Lap ghosts have immutable random UUIDs (a faster lap gets a new UUID), so popular ghosts cache at the edge
        return new Response(ghost, { headers: { ...headersFor(origin, SHARED_ANSWER_S.ghost), "Content-Type": "application/json; charset=utf-8" } });
      }
    } catch (err) {
      console.error("lap board", err);
      return json({ ok: false, error: "The lap board had a problem. Try again in a moment" }, 500, origin);
    }
  }

  // The career board (career-board.ts): careers sent at a season's end, a discipline's board, one career's seasons.
  // Off (404) unless ONLINE_CAREERS and the lap boards are on
  if (path === "/api/careers" || path.startsWith("/api/careers/")) {
    if (!config.careerBoard || !env.BOARD_DB) return json({ ok: false, code: "off", error: "The career board is off" }, 404, origin);
    const db = env.BOARD_DB;
    try {
      if (path === "/api/careers" && request.method === "POST") {
        // Counted apart from lap uploads on the same binding, before the hourly count on the database
        if (await overLimit(env.BOARD_LIMIT, request, "career:")) {
          console.warn(JSON.stringify({ event: "career_refused", status: 429, code: "limited" }));
          return json({ ok: false, code: "limited", error: "Too many careers sent, try again later" }, 429, origin);
        }
        const answer = await submitCareer({ db, ghosts: env.GHOSTS, now: Date.now }, request);
        return json(answer.body, answer.status, origin);
      }
      if (request.method === "GET") {
        if (await overLimit(env.PROFILE_LIMIT, request, "career:")) return json({ ok: false, code: "limited", error: "Too many requests, try again shortly" }, 429, origin);
        if (path === "/api/careers") {
          // A page without a name is the same for everyone: served through the Cache API like the lap board's. One
          // with a name says where that driver stands now
          if (!url.searchParams.has("name")) {
            const cacheKey = canonicalKey("/api/careers", url.searchParams, ["discipline", "limit", "offset"]);
            return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.careers, origin, () => listCareers(db, url), inject.statsCache);
          }
          const answer = await listCareers(db, url);
          return json(answer.body, answer.status, origin, 0);
        }
        const id = /^\/api\/careers\/([^/]+)$/.exec(path);
        if (id) {
          // One career's seasons, the same for everyone who opens it
          const cacheKey = canonicalKey(`/api/careers/${encodeURIComponent(id[1])}`, url.searchParams, ["name"]);
          return await cachedSharedAnswer(cacheKey, SHARED_ANSWER_S.career, origin, () => careerDetail(db, url, id[1]), inject.statsCache);
        }
      }
      return json({ ok: false, code: "notFound", error: "Not found" }, 404, origin);
    } catch (err) {
      console.error("career board", err instanceof Error ? err.message : "error");
      return json({ ok: false, code: "busy", error: "The career board had a problem. Try again in a moment" }, 500, origin);
    }
  }

  // A player's report of another driver in an online race (reports.ts)
  if (path === "/api/reports" && request.method === "POST") {
    if (!(config.races || config.rooms) || !env.BOARD_DB || !env.GHOSTS) return json({ ok: false, error: "Reports are off" }, 404, origin);
    if (env.BOARD_LIMIT) {
      const { success } = await env.BOARD_LIMIT.limit({ key: `report:${request.headers.get("CF-Connecting-IP") ?? "unknown"}` });
      if (!success) return json({ ok: false, error: "Too many reports. Wait a minute" }, 429, origin);
    }
    try {
      const answer = await submitReport({ db: env.BOARD_DB, clips: env.GHOSTS, now: Date.now }, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("report", err instanceof Error ? err.message : "error");
      return json({ ok: false, error: "The report couldn't be sent. Try again in a moment" }, 500, origin);
    }
  }

  if (path === "/api/usage" && request.method === "POST") {
    if (!config.usage || !env.BOARD_DB) return json({ ok: false, error: "The usage counter is off" }, 404, origin);
    if (env.USAGE_LIMIT) {
      const { success } = await env.USAGE_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (!success) return json({ ok: false, error: "Too many reports" }, 429, origin);
    }
    try {
      const answer = await recordUsage({ db: env.BOARD_DB, now: Date.now }, request);
      return json(answer.body, answer.status, origin);
    } catch (err) {
      console.error("usage", err);
      return json({ ok: false, error: "Not counted" }, 500, origin);
    }
  }

  // The owner's numbers. Every try counts against ADMIN_LIMIT before the key is looked at (a right key too, so a
  // guesser past the limit learns nothing from the answer), and anything short of the numbers is the plain
  // "Not found" every unknown path gets, which counts against the same limit: no key, a wrong one, a route that is
  // off. A fault while reading the numbers or the Donate presses, past the key, is a 503 "Busy"
  if (path === "/api/admin" || path.startsWith("/api/admin/")) {
    if (await overLimit(env.ADMIN_LIMIT, request)) return tooMany(origin);
    if (!(await adminKeyMatches(bearerKey(request), env.ADMIN_KEY))) return notFound(origin);
    if (path === "/api/admin/stats" && request.method === "GET" && env.BOARD_DB) {
      const races = config.races ? env.RACES : undefined;
      try {
        const nextRace = races ? async () => (({ startsMs, waiting }) => ({ startsMs, waiting }))(await raceWaiting(races, config.raceSlotS, url, Date.now())) : undefined;
        const answer = await adminStats({ db: env.BOARD_DB, now: Date.now, nextRace, accountsDb: config.accounts ? env.ACCOUNTS_DB : undefined }, url);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        // The message only: the request (and so the key) stays out of the logs
        console.error("admin stats failed:", err instanceof Error ? err.message : "error");
        return busy(origin);
      }
    }
    // The Donate presses per place (support.ts)
    if (path === "/api/admin/support" && request.method === "GET" && env.BOARD_DB) {
      try {
        const answer = await adminSupportReach(env.BOARD_DB, statsDays(url.searchParams.get("days")), Date.now());
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin support failed:", err instanceof Error ? err.message : "error");
        return busy(origin);
      }
    }
    // Cloudflare's own numbers for the site (analytics.ts), once an analytics token is set
    if (path === "/api/admin/cloudflare" && request.method === "GET" && analyticsConfigured(env)) {
      try {
        // Called as a plain function: the runtime's fetch refuses to run as another object's method
        const answer = await cloudflareStats(env, Date.now(), (input, init) => fetch(input, init));
        return json(answer, 200, origin);
      } catch (err) {
        console.error("cloudflare stats failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    // Driver badges given by hand (awards.ts): list, grant, revoke
    if (path === "/api/admin/awards" && request.method === "GET" && env.BOARD_DB) {
      try {
        const answer = await adminListAwards(env.BOARD_DB, url);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin awards list failed:", err instanceof Error ? err.message : "error");
        return busy(origin);
      }
    }
    if (path === "/api/admin/awards" && request.method === "POST" && env.BOARD_DB) {
      try {
        const answer = await adminGrantAward(env.BOARD_DB, request, Date.now());
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin awards grant failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    const awardDelete = /^\/api\/admin\/awards\/(\d{1,12})$/.exec(path);
    if (awardDelete && request.method === "DELETE" && env.BOARD_DB) {
      try {
        const answer = await adminRevokeAward(env.BOARD_DB, Number(awardDelete[1]));
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin awards revoke failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    const lapDelete = /^\/api\/admin\/laps\/([0-9a-f-]{36})$/i.exec(path);
    if (lapDelete && request.method === "DELETE" && env.BOARD_DB) {
      try {
        const answer = await adminDeleteLap(env.BOARD_DB, env.GHOSTS, lapDelete[1]);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin lap delete failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    const driverLapsDelete = /^\/api\/admin\/drivers\/([^/]+)\/laps$/.exec(path);
    if (driverLapsDelete && request.method === "DELETE" && env.BOARD_DB) {
      try {
        let name: string;
        try {
          name = decodeURIComponent(driverLapsDelete[1]);
        } catch {
          return json({ ok: false, error: "Invalid driver name" }, 400, origin);
        }
        const answer = await adminClearDriverLaps(env.BOARD_DB, env.GHOSTS, name);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin driver laps clear failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    // The Supporter badge by hand, for a name whose supporter lost their code (support.ts)
    const supporter = /^\/api\/admin\/supporters(?:\/([^/]+))?$/.exec(path);
    if (supporter && env.BOARD_DB && ((request.method === "POST" && !supporter[1]) || (request.method === "DELETE" && supporter[1]))) {
      try {
        let name: string;
        if (request.method === "POST") {
          const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
          name = typeof body?.name === "string" ? body.name : "";
        } else {
          try {
            name = decodeURIComponent(supporter[1]);
          } catch {
            return json({ ok: false, error: "Invalid driver name" }, 400, origin);
          }
        }
        const answer = await adminLinkSupporter(env.BOARD_DB, driverNameKey(name.trim()), Date.now(), request.method === "DELETE");
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin supporter failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    // The career board: one career of a driver's, or all of them (career-board.ts)
    const careerDelete = /^\/api\/admin\/careers\/([^/]+)(?:\/([A-Za-z0-9_-]{1,48}))?$/.exec(path);
    if (careerDelete && request.method === "DELETE" && env.BOARD_DB) {
      let name: string;
      try {
        name = decodeURIComponent(careerDelete[1]);
      } catch {
        return json({ ok: false, error: "Invalid driver name" }, 400, origin);
      }
      try {
        const answer = careerDelete[2] ? await adminDeleteCareer(env.BOARD_DB, name, careerDelete[2]) : await adminClearDriverCareers(env.BOARD_DB, name);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin career delete failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    if (path === "/api/admin/bans" && request.method === "GET" && env.BOARD_DB) {
      try {
        const answer = await adminListBans(env.BOARD_DB);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin bans list failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    const ban = /^\/api\/admin\/bans\/([^/]+)$/.exec(path);
    if (ban && (request.method === "POST" || request.method === "DELETE") && env.BOARD_DB) {
      let name: string;
      try {
        name = decodeURIComponent(ban[1]);
      } catch {
        return json({ ok: false, error: "Invalid driver name" }, 400, origin);
      }
      try {
        const answer =
          request.method === "POST" ? await adminBanDriver(env.BOARD_DB, env.GHOSTS, name, request, Date.now()) : await adminLiftBan(env.BOARD_DB, name);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin ban failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    if (path === "/api/admin/incidents" && request.method === "GET" && env.BOARD_DB) {
      try {
        const answer = await adminListIncidents(env.BOARD_DB, url, Date.now());
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin incidents failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    if (path === "/api/admin/reports" && request.method === "GET" && env.BOARD_DB) {
      try {
        const answer = await adminListReports(env.BOARD_DB, url);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin reports failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    const report = /^\/api\/admin\/reports\/([0-9a-f]{24})$/.exec(path);
    if (report && (request.method === "GET" || request.method === "POST") && env.BOARD_DB && env.GHOSTS) {
      try {
        const deps = { db: env.BOARD_DB, clips: env.GHOSTS, now: Date.now };
        const answer = request.method === "GET" ? await adminReport(deps, report[1]) : await adminResolveReport(deps, report[1], request);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin report failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    const incident = /^\/api\/admin\/incidents\/(open-\d{10,16}-\d{1,9}(?:-s\d{1,2})?)\/(\d{1,6})$/.exec(path);
    if (incident && (request.method === "GET" || request.method === "POST") && env.BOARD_DB) {
      try {
        const answer =
          request.method === "GET"
            ? await adminIncident(env.BOARD_DB, incident[1], Number(incident[2]))
            : await adminReviewIncident(env.BOARD_DB, incident[1], Number(incident[2]), request);
        return json(answer.body, answer.status, origin);
      } catch (err) {
        console.error("admin incident failed:", err instanceof Error ? err.message : "error");
        return notFound(origin);
      }
    }
    return notFound(origin);
  }

  if (await overLimit(env.ADMIN_LIMIT, request)) return tooMany(origin);
  return notFound(origin);
}
