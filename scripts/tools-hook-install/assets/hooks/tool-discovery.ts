/**
 * Tool-Discovery-Hook für opencode — Gegenstück zu tool-discovery.sh
 * (Claude Code UserPromptSubmit).
 *
 * Dünner Client: schickt den Prompt an den ai-rem `/discover`-REST-Endpoint.
 * Keyword-Extraktion, Suche, Kategorisierung und Caching laufen server-seitig.
 * Der Hook injiziert die Antwort als System-Kontext, damit vor jedem Eigenbau
 * (Bash/Write/Edit) erst die Tools-Registry geprüft wird:
 *   - <tools-first>         — Kernregel, in jedem Model-Call
 *   - <available-tools>     — relevanz-gematchte Tool-/Playbook-Treffer
 *   - <relevant-knowledge>  — passende Nicht-Tool-Entities
 *   - <routines>            — gepinnte Meta-Regeln, erster Prompt einer Session
 *                             und danach alle ROUTINES_EVERY Prompts
 *   - <active-context> / <context-uncertain> — aufgelöster privat/work-Kontext
 *
 * Zwei Hooks, weil opencode beides getrennt liefert:
 *   session hook "prompt"   → Prompt-Text + sessionID bei der Admission; hier läuft
 *                             der eine /discover-Roundtrip. Die wechselnden Blöcke
 *                             (Treffer, Routinen, Kontext) werden je messageID
 *                             gemerkt (Speicher + ~/.cache/ai-rem/opencode-discovery).
 *   session hook "context"  → läuft bei jedem Model-Call (und als "compaction" bei
 *                             der Zusammenfassung, gleicher Prefix); setzt die feste
 *                             <tools-first>-Regel in event.system und hängt jeden
 *                             gemerkten Block an SEINE User-Nachricht in
 *                             event.messages. Nur im Model-Call: nichts davon wird
 *                             gespeichert oder in der TUI angezeigt.
 *
 * Warum nicht alles in event.system: der System-Prompt steht vor der ganzen
 * History. Ein pro Prompt wechselnder Block machte jeden KV-Cache-Prefix ab dort
 * ungueltig — lokale Modelle (qwen38 auf mystudio) lasen bei jeder neuen
 * Nachricht die komplette Session neu ein (200k Token = 3-5 min). Jeder Block
 * bleibt fest an seiner Nachricht, damit der Prefix ueber die ganze Session gleich
 * bleibt; die Datei haelt das auch ueber Plugin-Reloads und Neustarts.
 *
 * Endpoint + Token kommen aus der ai-rem-Client-Konfiguration
 * (~/.config/ai-rem/client.json + keyring/device-token), dieselbe Quelle wie die
 * ai-rem-CLI. Fehler, Timeout oder kein Treffer bleiben still: ein defekter Hook
 * darf Prompt und Generierung nie blockieren. Ein Fehler wird pro Prompt
 * negativ gecacht, damit nicht jeder Tool-Schritt erneut 1,5 s wartet.
 *
 * Installation: tools_hook_install (kind=hooks, mode=apply) kopiert diese Datei nach
 * ~/.config/opencode/plugin/tool-discovery.ts. opencode lädt Plugin-Dateien dort
 * automatisch — eine Registrierung wie in ~/.claude/settings.json ist nicht nötig.
 */

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const TIMEOUT_MS = 1500
const MAX_HITS = 5
const SUMMARY_LEN = 120
const ROUTINES_EVERY = 10
const MAX_SESSIONS = 200
const HOME = homedir()
const CLIENT_JSON = join(HOME, ".config", "ai-rem", "client.json")
const TOKEN_FILE = join(HOME, ".config", "ai-rem", "keyring", process.env.AI_REM_KEYCHAIN_ACCOUNT || "device-token")
const CONTEXT_MAP = join(HOME, ".claude", "context-map.json")
const ACTIVE_CONTEXT = join(HOME, ".claude", ".active-context")
const BLOCK_DIR = join(HOME, ".cache", "ai-rem", "opencode-discovery")

const TOOLS_FIRST =
  "<tools-first>Vor jedem Eigenbau (Bash, Write, Edit, neues Script) zuerst die " +
  "Tools-Registry pruefen: search(...) im Code-Mode-Katalog, Ausfuehren ueber " +
  "tools.run_script — ein vorhandenes Tool schlaegt jede Eigenloesung.</tools-first>"

// Feht die ai-rem-Konfiguration, ist der Hook dauerhaft inaktiv — das war der
// Zustand, in dem der Claude-Hook monatelang ins Leere lief. Ein console.* von
// Plugins landet hier in keinem Log, also muss der Hinweis in den Kontext.
const NO_CONFIG =
  "<tools-discovery-inaktiv>Keine ai-rem-Konfiguration (~/.config/ai-rem/client.json " +
  "+ keyring) — der Discovery-Hook ist inaktiv, es fehlen Registry-Treffer und " +
  "gepinnte Routinen. Pruefen mit: ai-rem status, ai-rem doctor.</tools-discovery-inaktiv>"

type Hit = { type?: string; name?: string; summary?: string }
type DiscoverResponse = {
  keywords?: string[]
  tools?: Hit[]
  playbooks?: Hit[]
  knowledge?: Hit[]
  routines?: { name?: string; summary?: string }[]
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

/** (discover_url, bearer) aus Env/ai-rem-Client-Konfiguration. */
function airemConf(): { url: string; token: string } {
  let url = (process.env.AI_REM_DISCOVER_URL || "").trim()
  if (!url) {
    let base = (process.env.AI_REM_ENDPOINT || "").trim()
    if (!base) base = String(readJson(CLIENT_JSON)?.endpoint || "")
    if (base) {
      const root = base.replace(/\/+$/, "")
      url = root.endsWith("/mcp") ? `${root.slice(0, -4)}/discover` : `${root}/discover`
    }
  }
  let token = (process.env.AI_REM_TOKEN || "").trim()
  if (!token) {
    try {
      token = readFileSync(TOKEN_FILE, "utf8").trim()
    } catch {
      token = ""
    }
  }
  return { url, token }
}

/** Hybrid: Override-Datei → context-map gegen cwd → sonst 'private' + certain=false. */
function resolveContext(cwd: string): { context: string; certain: boolean } {
  try {
    const val = readFileSync(ACTIVE_CONTEXT, "utf8").trim().toLowerCase()
    if (val === "work" || val === "private") return { context: val, certain: true }
  } catch {
    /* kein Override */
  }
  let dir = process.cwd()
  try {
    dir = realpathSync(cwd || process.cwd())
  } catch {
    /* cwd nicht aufloesbar — dann bleibt process.cwd() der Massstab */
  }
  const cmap = readJson(CONTEXT_MAP) || {}
  let best = ""
  let bestLen = -1
  for (const ctx of ["work", "private"]) {
    for (const root of cmap[ctx] || []) {
      const r = String(root).replace(/^~(?=\/|$)/, HOME)
      if ((dir === r || dir.startsWith(r + "/")) && r.length > bestLen) {
        best = ctx
        bestLen = r.length
      }
    }
  }
  return best ? { context: best, certain: true } : { context: "private", certain: false }
}

/** Wechselnder Teil eines Blocks fuer die User-Nachricht: alles ausser <tools-first>. */
export function promptSuffix(block: string): string {
  return block.replace(TOOLS_FIRST, "").trim()
}

/**
 * Haengt jeden gemerkten Block an seine User-Nachricht (Match ueber die Message-ID).
 * content ist ein String oder eine Part-Liste; das Objekt wird ersetzt, nicht mutiert.
 */
export function injectBlocks(messages: any[], blocks: Record<string, string>): void {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    const block = m?.role === "user" && m.id ? blocks[m.id] : undefined
    if (!block) continue
    const content = typeof m.content === "string"
      ? `${m.content}\n\n${block}`
      : [...(m.content ?? []), { type: "text", text: `\n\n${block}` }]
    messages[i] = { ...m, content }
  }
}

function clip(text: string): string {
  return (text || "").slice(0, SUMMARY_LEN).trimEnd()
}

/**
 * Antwort → Kontext-Blöcke. <tools-first> und Kontext-Status kommen IMMER — die
 * Kernregel muss auch dann im Kontext stehen, wenn kein Keyword getroffen hat
 * (kein Treffer heisst nicht 'kein Tool'). exportiert für test_tool-discovery.mjs.
 */
export function renderBlocks(
  data: DiscoverResponse,
  context: string,
  certain: boolean,
  withRoutines: boolean,
): string {
  const tools = data.tools || []
  const playbooks = data.playbooks || []
  const knowledge = data.knowledge || []
  const routines = data.routines || []

  const lines: string[] = [TOOLS_FIRST]
  lines.push(
    certain
      ? `<active-context>${context}</active-context>`
      : "<context-uncertain>Kontext privat/work nicht eindeutig — 'private' angenommen. " +
        "Vor kontext-abhängigen Defaults (Design, Git-Account, Deploy-Ziel) bestätigen.</context-uncertain>",
  )

  if (withRoutines && routines.length) {
    lines.push("<routines>", `Immer geltende Regeln (ai-rem, Kontext: ${context}):`)
    for (const r of routines) lines.push(`- **${r.name}**: ${r.summary}`)
    lines.push("</routines>")
  }

  if (tools.length || playbooks.length) {
    const keywords = (data.keywords || []).join(", ")
    lines.push(
      "<available-tools>",
      `Aus ai-rem für deine Aufgabe relevant (Keywords: ${keywords}) — ` +
        "bevorzuge diese gegenüber Bash-/Edit-/Write-Eigenlösungen:",
    )
    for (const h of playbooks.slice(0, MAX_HITS)) lines.push(`- [Playbook] **${h.name}** — ${clip(h.summary || "")}`)
    for (const h of tools.slice(0, MAX_HITS)) lines.push(`- [Tool] **${h.name}** — ${clip(h.summary || "")}`)
    lines.push("</available-tools>")
  }

  if (knowledge.length) {
    lines.push("<relevant-knowledge>", "Aus ai-rem relevant (Kontext, keine Tools):")
    for (const h of knowledge.slice(0, MAX_HITS)) lines.push(`- [${h.type}] **${h.name}** — ${clip(h.summary || "")}`)
    lines.push("</relevant-knowledge>")
  }

  return lines.join("\n")
}

/** Ein Roundtrip nach /discover. Wirft bei Netz-/Timeout-Fehlern. */
async function discover(url: string, token: string, prompt: string, context: string): Promise<DiscoverResponse> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ prompt, context, max_hits: MAX_HITS }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`discover ${res.status}`)
  return (await res.json()) as DiscoverResponse
}

async function setup(ctx: any): Promise<() => void> {
  const cwd: string = ctx?.location?.directory ?? process.cwd()
  // sessionID → { prompts, system } — system ist der feste Teil fuer event.system.
  const sessions = new Map<string, { prompts: number; system: string }>()
  // sessionID → { messageID → Block } — lazy aus BLOCK_DIR geladen.
  const blocks = new Map<string, Record<string, string>>()
  const blocksFor = (sid: string): Record<string, string> => {
    let rec = blocks.get(sid)
    if (!rec) {
      rec = (readJson(join(BLOCK_DIR, `${sid}.json`)) as Record<string, string>) || {}
      if (blocks.size > MAX_SESSIONS) blocks.delete(blocks.keys().next().value as string)
      blocks.set(sid, rec)
    }
    return rec
  }

  await ctx.session.hook("prompt", async (event: any) => {
    const sid: string | undefined = event?.sessionID
    try {
      const prompt = String(event?.prompt?.text || "").trim()
      if (!sid || prompt.length < 5) return
      const { url, token } = airemConf()
      if (!url || !token) {
        // Einmal pro Session in den Kontext, danach still: ohne den Hinweis bleibt ein
        // inaktiver Hook unbemerkt.
        if (!sessions.has(sid)) sessions.set(sid, { prompts: 0, system: `${TOOLS_FIRST}\n${NO_CONFIG}` })
        return
      }
      const { context, certain } = resolveContext(cwd)
      const prompts = (sessions.get(sid)?.prompts ?? 0) + 1
      let block = TOOLS_FIRST
      try {
        const data = await discover(url, token, prompt, context)
        const withRoutines = prompts === 1 || prompts % ROUTINES_EVERY === 0
        block = renderBlocks(data, context, certain, withRoutines)
      } catch {
        // ai-rem gerade nicht erreichbar: Kernregel reicht, die braucht kein Netz. Der
        // Block bleibt pro Prompt gecacht, damit nicht jeder Tool-Schritt erneut wartet.
      }
      if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string)
      sessions.set(sid, { prompts, system: TOOLS_FIRST })
      const extra = promptSuffix(block)
      const mid: string | undefined = event?.messageID
      if (extra && mid) {
        const rec = blocksFor(sid)
        rec[mid] = extra
        try {
          mkdirSync(BLOCK_DIR, { recursive: true })
          writeFileSync(join(BLOCK_DIR, `${sid}.json`), JSON.stringify(rec))
        } catch {
          // Ohne Datei gilt der Block bis zum naechsten Plugin-Reload.
        }
      }
    } catch {
      // Niemals den Prompt blockieren — der Hook ist Extras, nicht Teil der Anfrage.
    }
  })

  const addContext = (event: any) => {
    try {
      const sid: string | undefined = event?.sessionID
      const system = sid ? sessions.get(sid)?.system ?? TOOLS_FIRST : undefined
      if (system) event.system.push({ type: "text", text: system })
      if (sid && Array.isArray(event.messages)) injectBlocks(event.messages, blocksFor(sid))
    } catch {
      // Hook-Ausnahme darf den Model-Call nicht kippen.
    }
  }
  const unregister = await ctx.session.hook("context", addContext)
  // Die Zusammenfassung (Compaction) schickt dieselbe History. Ohne denselben
  // System-Teil und dieselben Nachrichten-Bloecke weicht ihr Prompt nach ein paar
  // tausend Token ab und das lokale Modell liest die ganze Session neu ein
  // (mystudio 18.12.: 159k Token, 153 s, parallel zur laufenden Session).
  const unregisterCompaction = await ctx.session.hook("compaction", addContext)

  return () => {
    void unregister?.dispose?.()
    void unregisterCompaction?.dispose?.()
    sessions.clear()
  }
}

// opencode 2.x verlangt einen Default-Export mit id + setup.
export default { id: "tool-discovery", setup }
