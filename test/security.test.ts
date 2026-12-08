/**
 * Self-checks für die Security-Härtung (Issues #1, #2, #6).
 * Lauf:  node node_modules/tsx/dist/cli.mjs test/security.test.ts
 */
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { aiRemVerifier, bearerOk, isInside, isValidScriptName } from "../src/registry.js";
import { baseEnv } from "../src/script-executor.js";

// #2 Path-Traversal-Guard
const cache = "/home/u/.cache/tools-registry/scripts/foo";
assert.ok(isInside(cache, join(cache, "run.sh")), "normale Datei ist drin");
assert.ok(isInside(cache, join(cache, "sub/a.py")), "Unterordner ist drin");
assert.ok(!isInside(cache, join(cache, "../../.bashrc")), "../-Pfad fliegt raus");
assert.ok(isValidScriptName("magic3-design"), "gültiger Name");
assert.ok(!isValidScriptName("../x"), "Name mit .. abgewiesen");
assert.ok(!isValidScriptName("a/b"), "Name mit / abgewiesen");

// #6 Env-Whitelist
process.env.FAKE_SECRET = "leak-me";
process.env.LC_FOO = "x";
process.env.MY_EXTRA = "ok";
process.env.TOOLS_SCRIPT_ENV_PASSTHROUGH = "MY_EXTRA";
const env = baseEnv();
assert.ok(env.PATH !== undefined, "PATH durchgereicht");
assert.equal(env.FAKE_SECRET, undefined, "Secret NICHT durchgereicht");
assert.equal(env.LC_FOO, "x", "LC_*-Prefix durchgereicht");
assert.equal(env.MY_EXTRA, "ok", "Passthrough-Var durchgereicht");

// Registry-Auth: konstant-zeitlich, fail closed
assert.ok(bearerOk("Bearer s3cret", "s3cret"), "richtiges Token ok");
assert.ok(!bearerOk("Bearer s3creX", "s3cret"), "falsches Token abgewiesen");
assert.ok(!bearerOk("Bearer s3cret-longer", "s3cret"), "laengeres Token abgewiesen");
assert.ok(!bearerOk(undefined, "s3cret"), "ohne Header abgewiesen");
assert.ok(!bearerOk("Bearer ", undefined), "ohne Token nie ok");
assert.ok(!bearerOk("Bearer ", ""), "leeres Token nie ok");

// ai-rem-Verifier: 200/401 gecacht, Netzfehler/5xx fail closed, ohne Bearer kein Call.
// Der Nutzername aus {user, admin} geht ins Access-Protokoll der Registry ein.
let calls = 0;
const fake = (async (_u: unknown, init?: RequestInit) => {
  calls++;
  const h = (init?.headers as Record<string, string>).Authorization;
  if (h === "Bearer boom") throw new Error("down");
  if (h === "Bearer err") return new Response("", { status: 500 });
  if (h === "Bearer ohne-body") return new Response("", { status: 200 });
  const body = h === "Bearer good" ? { user: "markus", admin: true } : { user: null, admin: false };
  return new Response(JSON.stringify(body), { status: h === "Bearer good" ? 200 : 401 });
}) as typeof fetch;
const verify = aiRemVerifier("http://ai-rem.test/api/token/verify", fake);
assert.equal(await verify("Bearer good"), "markus", "gueltiges ai-rem-Token: Nutzername");
assert.equal(await verify("Bearer good"), "markus", "zweiter Aufruf aus dem Cache");
assert.equal(calls, 1, "Ergebnis gecacht");
assert.equal(await verify("Bearer ohne-body"), "unbekannt", "200 ohne Body: Zugang, aber ohne Namen");
assert.equal(await verify("Bearer bad"), null, "401 abgewiesen");
assert.equal(await verify("Bearer boom"), null, "ai-rem down = abgewiesen");
assert.equal(await verify("Bearer err"), null, "5xx abgewiesen");
const before = calls;
assert.equal(await verify("Bearer boom"), null, "Netzfehler nicht gecacht");
assert.equal(calls, before + 1, "Netzfehler erneut gefragt");
assert.equal(await verify(undefined), null, "ohne Header abgewiesen");
assert.equal(await verify("Basic x"), null, "falsches Schema abgewiesen");
assert.equal(calls, before + 1, "ohne Bearer kein Call an ai-rem");

console.log("ok: security self-checks passed");
