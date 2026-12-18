// Test für tool-discovery.ts — reine Render-Logik, ohne Netz und ohne opencode.
// Ausführen: node --test scripts/tools-hook-install/assets/hooks/test_tool-discovery.mjs
import assert from "node:assert/strict"
import test from "node:test"

import plugin, { injectBlocks, promptSuffix, renderBlocks } from "./tool-discovery.ts"

const long = "x".repeat(300)

test("leere Antwort -> nur Kernregel plus Kontext", () => {
  const md = renderBlocks({}, "private", true, true)
  assert.match(md, /<tools-first>/)
  assert.match(md, /<active-context>private<\/active-context>/)
  assert.ok(!md.includes("<available-tools>"), "keine Tool-Liste ohne Treffer")
  assert.ok(!md.includes("<routines>"), "keine Routinen ohne welche")
})

test("Tool-Treffer: tools-first plus Liste, Summary gekuerzt", () => {
  const md = renderBlocks(
    { keywords: ["markdown", "pdf"], tools: [{ type: "Tool", name: "tool_md_to_pdf", summary: long }] },
    "private",
    true,
    false,
  )
  assert.match(md, /<tools-first>/)
  assert.match(md, /<available-tools>/)
  assert.match(md, /- \[Tool\] \*\*tool_md_to_pdf\*\* — x{120}/)
  assert.ok(!md.includes("<routines>"), "Routinen nur, wenn due")
  assert.ok(!md.includes("<relevant-knowledge>"))
})

test("Kontext: sicher vs. unsicher", () => {
  const data = { knowledge: [{ type: "Decision", name: "d", summary: "s" }] }
  assert.match(renderBlocks(data, "work", true, false), /<active-context>work<\/active-context>/)
  assert.match(renderBlocks(data, "private", false, false), /<context-uncertain>/)
  assert.match(renderBlocks(data, "private", false, false), /<relevant-knowledge>/)
})

test("Routinen nur bei due, Playbook vor Tool", () => {
  const data = {
    routines: [{ name: "Tools-first", summary: "Regel" }],
    playbooks: [{ type: "Topic", name: "playbook_pdf_preview", summary: "p" }],
    tools: [{ type: "Tool", name: "tool_md_to_pdf", summary: "t" }],
  }
  const md = renderBlocks(data, "private", true, true)
  assert.match(md, /<routines>[\s\S]*Tools-first[\s\S]*<\/routines>/)
  assert.ok(md.indexOf("playbook_pdf_preview") < md.indexOf("tool_md_to_pdf"), "Playbooks zuerst")
})

test("promptSuffix: wechselnder Teil ohne tools-first (System-Prompt bleibt fest)", () => {
  const md = renderBlocks({ tools: [{ type: "Tool", name: "t", summary: "s" }] }, "private", true, false)
  const suffix = promptSuffix(md)
  assert.ok(!suffix.includes("<tools-first>"), "Kernregel bleibt im System-Prompt")
  assert.match(suffix, /<available-tools>/)
  assert.equal(promptSuffix(renderBlocks({}, "private", true, false)), "<active-context>private</active-context>")
})

test("injectBlocks: Block nur an seine User-Nachricht, String- und Part-Content", () => {
  const parts = [{ type: "text", text: "frage" }]
  const msgs = [
    { id: "m1", role: "user", content: parts },
    { id: "a1", role: "assistant", content: "antwort" },
    { id: "m2", role: "user", content: "noch was" },
    { id: "m3", role: "user", content: "ohne block" },
  ]
  injectBlocks(msgs, { m1: "<b1/>", m2: "<b2/>", a1: "<nie/>" })
  assert.deepEqual(msgs[0].content, [{ type: "text", text: "frage" }, { type: "text", text: "\n\n<b1/>" }])
  assert.equal(parts.length, 1, "Original-Parts unveraendert (nichts wird persistiert)")
  assert.equal(msgs[1].content, "antwort", "Assistant bleibt unberuehrt")
  assert.equal(msgs[2].content, "noch was\n\n<b2/>")
  assert.equal(msgs[3].content, "ohne block")
})

test("Compaction bekommt denselben System-Teil und dieselben Bloecke wie der Model-Call", async () => {
  const hooks = {}
  await plugin.setup({ location: { directory: "/tmp" }, session: { hook: async (name, fn) => { hooks[name] = fn; return { dispose() {} } } } })
  assert.ok(hooks.context && hooks.compaction, "context und compaction registriert")
  const run = (name) => {
    const ev = { sessionID: "ses_test", system: [], messages: [] }
    hooks[name](ev)
    return JSON.stringify(ev)
  }
  assert.equal(run("compaction"), run("context"))
  assert.match(run("compaction"), /<tools-first>/)
})
