import assert from "node:assert/strict";
import test from "node:test";
import { isPrimaryUrl, loadConfig } from "../pipeline/config.mjs";
import { monitor } from "../pipeline/run.mjs";
import { d1, strictFetch } from "./helpers.mjs";

test("every configured feed is a primary source the monitor will keep, with a unique id", () => {
  const { sources, primaryDomains } = loadConfig({});
  assert.ok(sources.length >= 36, `${sources.length} feeds`);
  assert.equal(new Set(sources.map((source) => source.id)).size, sources.length);
  for (const source of sources) {
    assert.equal(source.kind, "feed");
    // Feed hosts that differ from their item hosts (apps.bea.gov, defense.gov -> war.gov) still sit under a primary domain.
    assert.ok(isPrimaryUrl(source.url, primaryDomains), `${source.id} is not under a primary domain`);
  }
  for (const itemHost of ["https://www.war.gov/News/Releases/Release/Article/1/", "https://www.boj.or.jp/en/x.htm", "https://ustr.gov/a",
    "https://www.snb.ch/en/a", "https://www.fsb.org/2026/12/a/", "https://www.wto.org/english/news_e/a.htm", "https://press.un.org/en/2026/a.doc.htm"]) {
    assert.ok(isPrimaryUrl(itemHost, primaryDomains), itemHost);
  }
});

test("the monitor reads feeds round robin, feedsPerRun at a time, and covers every feed", async (t) => {
  const DB = d1("schema.sql", "x-schema.sql", "pipeline-schema.sql");
  const fetched = [];
  strictFetch(t, async (url) => { fetched.push(url); return new Response("<rss><channel></channel></rss>"); });
  const sources = Array.from({ length: 7 }, (_, i) => ({ id: `f${i}`, kind: "feed", url: `https://www.sec.gov/f${i}.rss` }));
  const env = { DB, SOURCES_JSON: JSON.stringify(sources), LEAD_ACCOUNTS_JSON: "[]", CADENCE_JSON: JSON.stringify({ feedsPerRun: 3 }) };
  const first = await monitor(env, Date.now());
  assert.equal(first.feeds, 3);
  await monitor(env, Date.now());
  await monitor(env, Date.now());
  assert.equal(fetched.length, 9);
  assert.deepEqual(new Set(fetched).size, 7, "three runs of three cover all seven feeds");
});
