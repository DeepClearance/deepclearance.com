import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { publishProblem } from "../lib/editions.mjs";
import { checkDraft } from "../pipeline/guardrails.mjs";
import { loadConfig } from "../pipeline/config.mjs";

const env = { MEDIA: { head: async () => ({}) } };
const article = {
  slug: "dpartment-of-justice-files-a-complaint",
  title: "Dpartment of Justice files a complaint",
  summary: "A filing.",
  date: "2026-12-08",
  paragraphs: ["The filing names the department."],
  sources: [{ title: "DOJ", url: "https://www.justice.gov/example", text: "The Department of Justice filed a complaint." }],
  updates: [],
};

test("publish fails when the headline contains Dpartment", async () => {
  assert.equal(await publishProblem(article, env), "The headline contains Dpartment.");
  const config = loadConfig({});
  const evidence = [{
    url: "https://www.justice.gov/example",
    finalUrl: "https://www.justice.gov/example",
    ok: true,
    status: 200,
    fetchedAt: "2026-12-08T00:00:00.000Z",
    sha256: "a".repeat(64),
    text: "The Department of Justice filed a complaint.",
  }];
  const draft = {
    slug: "dpartment-of-justice-files-a-complaint",
    title: "Dpartment of Justice files a complaint",
    summary: "A filing.",
    paragraphs: ["The filing names the department."],
    xCopy: "The Department of Justice filed a complaint.",
    claims: [{ claim: "DOJ filed.", quote: "Department of Justice filed a complaint", sourceUrl: evidence[0].url }],
  };
  assert.match(checkDraft(draft, evidence, config).reasons.join(), /Dpartment/);
});

test("the dispatch digest form posts email and source slug, and never a key", () => {
  const source = readFileSync(new URL("../../components/DispatchLoop.js", import.meta.url), "utf8");
  assert.match(source, /\/api\/digest/);
  assert.match(source, /source_slug/);
  assert.doesNotMatch(source, /api[_-]?key/i);
  assert.doesNotMatch(source, /mint/);
});
