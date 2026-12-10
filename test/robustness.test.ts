/**
 * Self-checks für die Robustheits-Fixes (Issues #3, #4).
 * Lauf:  node node_modules/tsx/dist/cli.mjs test/robustness.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdir, writeFile, readdir, readFile, utimes, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// #4 GC alter Run-Dirs
const root = join(tmpdir(), "gc-test-" + process.pid);
process.env.TOOLS_RUNS_DIR = root;
const { gcRuns } = await import("../src/run-context.js");
await mkdir(join(root, "old"), { recursive: true });
await mkdir(join(root, "new"), { recursive: true });
const past = new Date(Date.now() - 48 * 3600 * 1000);
await utimes(join(root, "old"), past, past);
assert.equal(await gcRuns(), 1, "ein altes run-dir entfernt");
assert.deepEqual(await readdir(root), ["new"], "nur das junge bleibt");

// #3 Script-Timeout
process.env.TOOLS_SCRIPT_TIMEOUT_MS = "300";
const d = join(tmpdir(), "to-test-" + process.pid);
await mkdir(d, { recursive: true });
const exe = join(d, "run.sh");
await writeFile(exe, "#!/usr/bin/env bash\nsleep 5\n");
await chmod(exe, 0o755);
const { executeScript } = await import("../src/script-executor.js");
const { ensureRun } = await import("../src/run-context.js");
const t0 = Date.now();
const res = await executeScript({ dir: d, execPath: exe, manifest: { name: "t" } } as any, {}, await ensureRun());
assert.equal(res.status, "error", "Timeout liefert status=error");
assert.ok(Date.now() - t0 < 2000, "vor sleep-Ende abgebrochen");
// Manifest-Limit schlaegt das globale: 300 ms global, 3 s im Manifest -> sleep 1 laeuft durch
await writeFile(exe, "#!/usr/bin/env bash\nsleep 1\n");
const slow = await executeScript({ dir: d, execPath: exe, manifest: { name: "t", timeout_ms: 3000 } } as any, {}, await ensureRun());
assert.equal(slow.status, "ok", "timeout_ms im Manifest verlaengert das Limit");

// Settings der Installation (aus dem Katalog) erreichen das Script, obwohl sie nicht
// in der Env-Whitelist stehen — sonst weiß ein Script nie, wo seine Installation steht.
await writeFile(exe, "#!/usr/bin/env bash\nprintf '%s' \"${TOOLS_DEMO:-}\" > \"$TOOLS_RUN_DIR/out\"\n");
const ie = await executeScript(
  { dir: d, execPath: exe, manifest: { name: "t" } } as any, {}, await ensureRun(), { TOOLS_DEMO: "aus-dem-katalog" }
);
assert.equal(await readFile(join(ie.run_dir, "out"), "utf8"), "aus-dem-katalog", "installEnv landet in der Script-Umgebung");

console.log("ok: robustness self-checks passed");

// Zwei Ebenen: eigene Scripts überschreiben mitgelieferte, fehlende Ebene ist kein Fehler
{
  const { loadLayered } = await import("../src/script-loader.js");
  const base = join(tmpdir(), "layers-test-" + process.pid);
  const mk = async (root: string, dir: string, desc: string) => {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, "manifest.yaml"), `name: ${dir.replace(/-/g, "_")}\ndescription: ${desc}\ninputs: {}\nexec: run.sh\n`);
  };
  await mk(join(base, "builtin"), "a-tool", "builtin");
  await mk(join(base, "builtin"), "b-tool", "builtin");
  await mk(join(base, "user"), "b-tool", "user");
  await mk(join(base, "user"), "c-tool", "user");
  const got = Object.fromEntries((await loadLayered([join(base, "builtin"), join(base, "user")]))
    .map((s) => [s.manifest.name, s.manifest.description]));
  assert.deepEqual(got, { a_tool: "builtin", b_tool: "user", c_tool: "user" }, "eigene Ebene gewinnt");
  const only = await loadLayered([join(base, "builtin"), join(base, "fehlt")]);
  assert.equal(only.length, 2, "fehlende Ebene = nur mitgelieferte");
  console.log("ok: layered scripts");
}
