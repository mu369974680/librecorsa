-- Day-by-day summaries of the anonymous usage counter (cloudflare/api/usage-summary.ts). `usage_daily` keeps a row per
-- day, circuit, car, mode and country (~20k a day by Dec 2026), and the numbers page and /stats read every one of the
-- range for each total. These keep each finished day by the groupings those pages read: ~400 rows a day.
--
-- The hourly cron fills them a finished day at a time, oldest first, and moves `usage_summary_state.through` on to
-- the last day it filled. Readers take the summaries up to `through` and add up the raw rows after it, so the answer is
-- the same whether a day is summarized yet or not. A finished day gets no new rows: a report counts on the day the
-- Worker takes it.
--
-- Raw rows of summarized days older than 90 days are deleted by the cron. The circuits' laps to date
-- (`usage_track_totals`, migration 0024) must not lose them, so its delete trigger goes.

CREATE TABLE usage_sum_track_mode (
  day TEXT NOT NULL,
  track_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  sessions INTEGER NOT NULL,
  minutes REAL NOT NULL,
  laps INTEGER NOT NULL,
  PRIMARY KEY (day, track_id, mode)
);

CREATE TABLE usage_sum_country (
  day TEXT NOT NULL,
  country TEXT NOT NULL,
  sessions INTEGER NOT NULL,
  minutes REAL NOT NULL,
  laps INTEGER NOT NULL,
  PRIMARY KEY (day, country)
);

CREATE TABLE usage_sum_vehicle (
  day TEXT NOT NULL,
  vehicle TEXT NOT NULL,
  sessions INTEGER NOT NULL,
  minutes REAL NOT NULL,
  laps INTEGER NOT NULL,
  PRIMARY KEY (day, vehicle)
);

CREATE TABLE usage_summary_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  through TEXT NOT NULL
);

DROP TRIGGER IF EXISTS usage_track_totals_delete;
