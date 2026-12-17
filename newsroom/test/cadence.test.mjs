import assert from "node:assert/strict";
import test from "node:test";
import { HARD_MAX_PER_HOUR, loadConfig } from "../pipeline/config.mjs";
import { gate } from "../pipeline/scheduler.mjs";
import { d1 } from "./helpers.mjs";

// Kalshi and Polymarket each post about 60 originals a day (DC cadence research, 2026-11-26).
// Paramaribo is UTC-3, so Josh's 16:00-19:00 peak is 19-22 UTC; the US-market peak is 13-17 UTC.
const PEAK_HOURS = [13, 14, 15, 16, 19, 20, 21];
const DAY = 86400_000;

// Runs the real gate every 6 minutes (the cron) with a post always ready, and records when it opens.
async function simulate(days) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const start = Date.parse("2026-12-01T00:00:00Z");
  const times = [];
  for (let at = start; at < start + days * DAY; at += 360_000) {
    if (await gate({ DB }, at, "auto")) continue;
    times.push(at);
    await DB.prepare("INSERT INTO x_distribution (slug, revision, status, updated_at) VALUES (?, 1, 'posted', ?)")
      .bind(`post-${times.length}`, new Date(at).toISOString().slice(0, 19).replace("T", " ")).run();
  }
  return { times, start };
}

test("the default cadence matches Kalshi and Polymarket: 60 a day within the hard hourly cap", () => {
  const { cadence } = loadConfig({});
  assert.equal(cadence.postsPerDay, 60);
  assert.ok(cadence.maxPerHour <= HARD_MAX_PER_HOUR);
  assert.ok(cadence.peakWindowsUtc.some(([start, end]) => start <= 19 && end >= 22), "16:00-19:00 Paramaribo is a peak");
});

test("automatic posting reaches 60 a day, never more, spread evenly around the clock", async () => {
  const { times, start } = await simulate(4);
  const lastDay = times.filter((at) => at >= start + 3 * DAY);
  assert.ok(lastDay.length >= 59 && lastDay.length <= 60, "posts on the last day: " + lastDay.length);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 20 * 60_000, "minimum gap holds");
  for (let i = 1; i < lastDay.length; i++) assert.ok(lastDay[i] - lastDay[i - 1] <= 30 * 60_000, "no gap over 30 minutes");
  const hours = new Set(lastDay.map((at) => new Date(at).getUTCHours()));
  assert.equal(hours.size, 24, "posts in every hour, including 04-09 UTC");
  for (const at of times) assert.ok(times.filter((other) => other > at - 3600_000 && other <= at).length <= 6, "hourly cap holds");
  for (const at of times) assert.ok(times.filter((other) => other > at - DAY && other <= at).length <= 60, "rolling daily cap holds");
});
