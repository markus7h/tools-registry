/**
 * Idle-Compaction für opencode — Gegenstück zu Claude Codes eingebautem
 * `idleCompaction`.
 *
 * Nach IDLE_COMPACT_MIN (Standard 60) Minuten ohne neuen Turn wird die Session
 * kompaktiert, wenn der Kontext mindestens IDLE_COMPACT_PCT (Standard 60) % des
 * Modellfensters belegt. Der Prompt-/KV-Cache ist dann ohnehin kalt; die
 * Zusammenfassung spart beim nächsten Prompt das Neu-Einlesen der ganzen History
 * (lokale Modelle: Minuten). `0` bei einer der Variablen schaltet ab.
 *
 * Belegt = Tokens des letzten abgeschlossenen Assistant-Turns (input + output +
 * cache read/write), Fenster = limit.context aus ctx.model.list(). Läuft ein Turn
 * oder wartet ein neuer Prompt, passiert nichts. Andere Plugins (z.B. ai-rem)
 * sehen die Compaction über ihre session.compaction.*-Events.
 *
 * Nur opencode 2.x (ctx.session.compact).
 */

const envNum = (name: string, dflt: number): number => {
  const raw = process.env[name]
  const v = Number(raw)
  return raw !== undefined && raw !== "" && Number.isFinite(v) ? v : dflt
}
const COMPACT_MS = envNum("IDLE_COMPACT_MIN", 60) * 60 * 1000
const COMPACT_PCT = envNum("IDLE_COMPACT_PCT", 60)

// Turn beendet (egal wie) = idle. session.idle gibt es in v2 nur noch als Altlast.
const IDLE = new Set([
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

/** Belegter Kontext des letzten abgeschlossenen Assistant-Turns, sonst null. */
export function lastUsage(raw: any[]): { used: number; providerID: string; modelID: string } | null {
  for (let i = (raw?.length ?? 0) - 1; i >= 0; i--) {
    const m = raw[i]
    if (m?.type === "user") return null // neuer Prompt wartet/läuft
    if (m?.type !== "assistant") continue
    if (!m.time?.completed || !m.tokens) return null
    const t = m.tokens
    const used = (t.input ?? 0) + (t.output ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)
    const providerID = m.model?.providerID
    const modelID = m.model?.id
    return used && providerID && modelID ? { used, providerID, modelID } : null
  }
  return null
}

/** Ab welcher Belegung kompaktiert wird; 0 = nie. */
export function shouldCompact(used: number, limit: number | undefined, pct = COMPACT_PCT): boolean {
  return pct > 0 && !!limit && used >= (limit * pct) / 100
}

async function setup(ctx: any): Promise<() => void> {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const controller = new AbortController()

  async function compact(sessionID: string): Promise<void> {
    const u = lastUsage((await ctx.session.context({ sessionID })) ?? [])
    if (!u) return
    const list = await ctx.model.list()
    const models: any[] = Array.isArray(list) ? list : (list?.data ?? [])
    const limit = models.find((m) => m?.id === u.modelID && m?.providerID === u.providerID)?.limit?.context
    if (shouldCompact(u.used, limit)) await ctx.session.compact({ sessionID })
  }

  function idle(sessionID: string): void {
    clearTimeout(timers.get(sessionID))
    const t = setTimeout(() => {
      timers.delete(sessionID)
      void compact(sessionID).catch(() => {})
    }, COMPACT_MS)
    ;(t as any).unref?.() // opencode darf deswegen nicht weiterlaufen
    timers.set(sessionID, t)
  }

  if (COMPACT_MS > 0 && COMPACT_PCT > 0) {
    // Der Eventstream ist "volatile": ein langsamer Konsument fliegt raus. Neu verbinden.
    void (async () => {
      let delay = 1000
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            delay = 1000
            const d = event?.data ?? event?.properties ?? {}
            if (IDLE.has(event?.type) && d.sessionID && !d.info?.parentID) idle(d.sessionID)
          }
        } catch {
          // Stream abgerissen
        }
        if (controller.signal.aborted) break
        await new Promise((r) => setTimeout(r, delay))
        delay = Math.min(delay * 2, 30000)
      }
    })()
  }

  return () => {
    controller.abort()
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
  }
}

// opencode 2.x verlangt einen Default-Export mit id + setup.
export default { id: "idle-compact", setup }
