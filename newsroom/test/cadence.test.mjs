import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../pipeline/config.mjs";
import { gate } from "../pipeline/scheduler.mjs";
import { d1 } from "./helpers.mjs";

// Paramaribo is UTC-3, so the 16:00-19:00 peak is 19-22 UTC.
const PEAK = [19, 22];
const DAY = 86400_000;

// Runs the real gate every 10 minutes (the cron) with a post always ready, and records when it opens.
async function simulate(days) {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const env = { DB, POSTING_MODE: "auto", AUTO_POSTING_ENABLED: "true" };
  const start = Date.parse("2026-12-01T00:00:00Z");
  const times = [];
  for (let at = start; at < start + days * DAY; at += 600_000) {
    if (await gate(env, at, "auto")) continue;
    times.push(at);
    await DB.prepare("INSERT INTO x_distribution (slug, revision, status, updated_at) VALUES (?, 1, 'posted', ?)")
      .bind(`post-${times.length}`, new Date(at).toISOString().slice(0, 19).replace("T", " ")).run();
  }
  return { times, start };
}

test("the default cadence is 24 a day with the peak at 16:00-19:00 Paramaribo", () => {
  const { cadence } = loadConfig({});
  assert.equal(cadence.postsPerDay, 24);
  assert.deepEqual(cadence.peakWindowsUtc, [PEAK]);
});

test("automatic posting reaches 24 a day, never more, weighted to the peak and silent in quiet hours", async () => {
  const { times, start } = await simulate(4);
  const lastDay = times.filter((at) => at >= start + 3 * DAY);
  assert.equal(lastDay.length, 24);
  const hours = lastDay.map((at) => new Date(at).getUTCHours());
  const inPeak = hours.filter((hour) => hour >= PEAK[0] && hour < PEAK[1]).length;
  assert.ok(inPeak >= 8, `peak window got ${inPeak} of 24`);
  // 3 of 24 hours (12.5%) carry at least a third of the posts: more than double the average density.
  assert.ok(inPeak / 24 >= 2.5 * (3 / 24), "peak density is at least 2.5x the daily average");
  assert.ok(hours.every((hour) => hour < 3 || hour >= 9), "no post in quiet hours 03-09 UTC");
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 15 * 60_000, "minimum gap holds");
  for (const at of times) assert.ok(times.filter((other) => other > at - 3600_000 && other <= at).length <= 4, "hourly cap holds");
});
