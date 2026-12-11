import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { postingMode } from "../pipeline/config.mjs";

const vars = Object.fromEntries([...readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").split("[vars]")[1].split(/^\[/m)[0]
  .matchAll(/^([A-Z_]+)\s*=\s*"([^"]*)"/gm)].map(([, key, value]) => [key, value]));

test("go-live: automatic posting is on, with the duplicate check on and the kill switch available", () => {
  assert.equal(postingMode(vars), "auto");
  assert.equal(vars.DEDUPE_ENABLED, "true", "Josh: the duplicate check must be on before the newsroom sends");
  assert.equal(vars.POSTING_KILL_SWITCH, "off", "kill switch present and not engaged");
});
