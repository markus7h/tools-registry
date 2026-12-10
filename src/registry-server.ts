#!/usr/bin/env node
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve, relative, dirname, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { loadLayered } from "./script-loader.js";
import { aiRemVerifier, bearerOk } from "./registry.js";

/**
 * Registry-Server: liefert das Script-Verzeichnis über HTTP aus, damit lokale
 * tools-registry-Instanzen den Katalog ziehen und lokal cachen können — ein von SMB
 * unabhängiger Pfad. Läuft zentral (Container auf einem Host). Quelle = das per
 * Bind-Mount eingehängte scripts/-Verzeichnis (kein Rebuild bei Script-Änderung).
 *
 * Endpoints:
 *   GET /health                              -> "ok"
 *   GET /registry                            -> { version, scripts:[{name,manifest,files}] }
 *   GET /registry/file?script=<n>&path=<rel> -> Rohbytes einer Script-Datei
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..");
// Zwei Ebenen: mitgelieferte Scripts (im Image, kommen mit jedem Release neu) und
// eigene Scripts (Volume/Bind-Mount, legen Nutzer direkt an, überleben Releases).
// Gleicher Verzeichnisname → die eigene Version gewinnt.
const SCRIPTS_ROOT = resolve(process.env.TOOLS_SCRIPTS_DIR ?? join(PROJECT_ROOT, "scripts"));
const USER_SCRIPTS_ROOT = process.env.TOOLS_USER_SCRIPTS_DIR?.trim();
const ROOTS = USER_SCRIPTS_ROOT ? [SCRIPTS_ROOT, resolve(USER_SCRIPTS_ROOT)] : [SCRIPTS_ROOT];
const PORT = Number(process.env.PORT ?? 3457);
const HOST = process.env.HOST ?? "0.0.0.0";
// ponytail: Shared-Bearer-Token statt Katalog-Signatur — genügt fürs vertrauenswürdige LAN.
// Upgrade-Pfad = Ed25519-Signatur, falls die Registry je außerhalb des LAN exponiert wird.
const TOKEN = process.env.TOOLS_REGISTRY_TOKEN;
// Ohne Token lief die Registry bisher still offen. Jetzt: Start verweigern, ausser
// bewusst fuer lokale Entwicklung freigegeben.
const ALLOW_NO_AUTH = process.env.TOOLS_REGISTRY_ALLOW_NO_AUTH === "1";
// Persönliche ai-rem-Token, z.B. http://mystorage:3456/api/token/verify. Static-Token
// bleibt parallel gültig, bis alle Clients umgestellt sind.
const AI_REM_VERIFY_URL = process.env.AI_REM_VERIFY_URL?.trim();
const aiRemUser = AI_REM_VERIFY_URL ? aiRemVerifier(AI_REM_VERIFY_URL) : async () => null;
if (!TOKEN && !AI_REM_VERIFY_URL && !ALLOW_NO_AUTH) {
  console.error("TOOLS_REGISTRY_TOKEN/AI_REM_VERIFY_URL fehlt — Start verweigert (lokal ohne Auth: TOOLS_REGISTRY_ALLOW_NO_AUTH=1)");
  process.exit(1);
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p, base)));
    else out.push(relative(base, p));
  }
  return out;
}

/**
 * Einstellungen, die zu DIESER Installation gehören und jeder Client automatisch bekommt —
 * ein Setting je Installation, nicht je Client. Darin nichts Geheimes: der Katalog ist für
 * jeden lesbar, der die Auth passiert hat.
 */
const INSTALL_ENV: Record<string, string> = {};
if (process.env.TOOLS_CONVERT_URL) INSTALL_ENV.TOOLS_CONVERT_URL = process.env.TOOLS_CONVERT_URL;

/** Baut den Katalog frisch aus der Platte; version = sha256 über alle Dateien. */
async function buildCatalog() {
  const scripts = (await loadLayered(ROOTS)).sort((a, b) =>
    a.manifest.name.localeCompare(b.manifest.name)
  );
  const hash = createHash("sha256");
  const entries = [];
  const dirs = new Map<string, string>();
  for (const s of scripts) {
    // Identifier = Verzeichnisname (für Datei-Pfade). Der MCP-Tool-Name kommt
    // aus dem manifest, das der Client lokal aus dem Cache liest.
    const dir = basename(s.dir);
    const files = (await listFiles(s.dir)).sort();
    for (const rel of files) {
      const buf = await readFile(join(s.dir, rel));
      hash.update(dir).update("/").update(rel).update("\0").update(buf);
    }
    entries.push({ name: dir, manifest: s.manifest, files });
    dirs.set(dir, s.dir);
  }
  scriptDirs = dirs;
  return { version: hash.digest("hex"), scripts: entries, env: INSTALL_ENV };
}

/** Höchste mtime im Script-Baum — billiger Änderungs-Indikator (kein read+hash). */
async function treeMaxMtime(dir: string): Promise<number> {
  let max = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    max = e.isDirectory() ? Math.max(max, await treeMaxMtime(p)) : Math.max(max, (await stat(p)).mtimeMs);
  }
  return max;
}

// Verzeichnisname → absoluter Pfad der gewählten Ebene, gefüllt von buildCatalog.
let scriptDirs = new Map<string, string>();

// Katalog cachen, nur bei mtime-Änderung neu bauen (jeder Client pollt alle 5s).
let cachedCatalog: Awaited<ReturnType<typeof buildCatalog>> | null = null;
let cachedMtime = -1;

async function getCatalog(): Promise<Awaited<ReturnType<typeof buildCatalog>>> {
  // Fehlende Ebene zählt als 0; andere Fehler erzwingen einen Neubau.
  let mtime = 0;
  for (const root of ROOTS) {
    mtime = Math.max(mtime, await treeMaxMtime(root).catch((e) => (e?.code === "ENOENT" ? 0 : Date.now())));
  }
  if (!cachedCatalog || mtime !== cachedMtime) {
    cachedCatalog = await buildCatalog();
    cachedMtime = mtime;
  }
  return cachedCatalog;
}

function send(res: ServerResponse, status: number, body: string | Buffer, type = "application/json", headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": type, ...headers });
  res.end(body);
}

/**
 * Protokoll wie vault-api: eine Zeile je Zugriff, der die Auth passiert hat —
 * `access user=… aktion=… item=…`, nie ein Token. Abgelehnte Zugriffe (401) bleiben
 * ungeprotokolliert: ein falsch bestückter Client pollt alle 5s und würde die
 * Container-Logs zulaufen lassen.
 */
function access(user: string, aktion: string, item = "") {
  process.stderr.write(`[tools-registry] access user=${user} aktion=${aktion}${item ? ` item=${item}` : ""}\n`);
}

// Der Katalog-Poll kommt alle 5s wieder, gemeldet wird er nur einmal je (Nutzer,
// Katalogversion) — sonst ist das Protokoll nach einem Tag unbrauchbar.
const loggedCatalog = new Set<string>();

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (req.method !== "GET") return send(res, 405, JSON.stringify({ error: "method not allowed" }));

  if (url.pathname === "/health") return send(res, 200, "ok", "text/plain");

  // Auth außer /health; ohne Token nur mit TOOLS_REGISTRY_ALLOW_NO_AUTH=1 offen.
  // user: Person aus ai-rem, "service" für den geteilten Token, "-" ohne Auth-Modus.
  const auth = req.headers.authorization;
  let user = "-";
  if (!ALLOW_NO_AUTH) {
    user = bearerOk(auth, TOKEN) ? "service" : (await aiRemUser(auth)) ?? "";
    if (!user) return send(res, 401, JSON.stringify({ error: "unauthorized" }));
  }

  if (url.pathname === "/registry") {
    const cat = await getCatalog();
    const etag = `"${cat.version}"`;
    if (req.headers["if-none-match"] === etag) return send(res, 304, "", "application/json", { ETag: etag });
    const seen = `${user}|${cat.version}`;
    if (!loggedCatalog.has(seen)) {
      if (loggedCatalog.size > 500) loggedCatalog.clear();
      loggedCatalog.add(seen);
      access(user, "catalog");
    }
    return send(res, 200, JSON.stringify(cat), "application/json", { ETag: etag });
  }

  if (url.pathname === "/registry/file") {
    const script = url.searchParams.get("script") ?? "";
    const path = url.searchParams.get("path") ?? "";
    if (!NAME_RE.test(script)) return send(res, 400, JSON.stringify({ error: "invalid script" }));
    await getCatalog(); // füllt scriptDirs aktuell
    const scriptDir = scriptDirs.get(script);
    if (!scriptDir) return send(res, 404, JSON.stringify({ error: "not found" }));
    const target = resolve(scriptDir, path);
    if (!target.startsWith(scriptDir + sep)) {
      return send(res, 400, JSON.stringify({ error: "path traversal" }));
    }
    try {
      const buf = await readFile(target);
      access(user, "file", script);
      return send(res, 200, buf, "application/octet-stream");
    } catch {
      return send(res, 404, JSON.stringify({ error: "not found" }));
    }
  }

  return send(res, 404, JSON.stringify({ error: "not found" }));
}

const httpServer = createServer((req, res) => {
  handle(req, res).catch((err) => {
    process.stderr.write(`[tools-registry] error: ${String(err)}\n`);
    if (!res.headersSent) send(res, 500, JSON.stringify({ error: "internal" }));
  });
});

httpServer.listen(PORT, HOST, () => {
  process.stderr.write(`[tools-registry] serving ${ROOTS.join(" + ")} on http://${HOST}:${PORT}\n`);
});
