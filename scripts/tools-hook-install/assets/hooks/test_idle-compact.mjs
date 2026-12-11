// Test für idle-compact.ts — Füllstand und Schwelle, ohne opencode.
// Ausführen: node --test scripts/tools-hook-install/assets/hooks/test_idle-compact.mjs
import assert from "node:assert/strict"
import test from "node:test"

import { lastUsage, shouldCompact } from "./idle-compact.ts"

const TOK = { input: 100, output: 10, cache: { read: 1000, write: 50 } }
const done = { type: "assistant", time: { completed: 1 }, tokens: TOK, model: { id: "m", providerID: "p" } }

test("abgeschlossener Turn: Summe aus input, output und Cache", () => {
  assert.deepEqual(lastUsage([{ type: "user", text: "hi" }, done, { type: "compaction" }]), {
    used: 1160,
    providerID: "p",
    modelID: "m",
  })
})

test("laufender Turn oder wartender Prompt: nicht kompaktieren", () => {
  assert.equal(lastUsage([done, { type: "user", text: "weiter" }]), null)
  assert.equal(lastUsage([{ ...done, time: {} }]), null)
  assert.equal(lastUsage([]), null)
})

test("Schwelle 60 % vom Modellfenster", () => {
  assert.equal(shouldCompact(157_287, 262_144, 60), true)
  assert.equal(shouldCompact(157_285, 262_144, 60), false)
  assert.equal(shouldCompact(200_000, undefined, 60), false) // Fenster unbekannt
  assert.equal(shouldCompact(200_000, 262_144, 0), false) // abgeschaltet
})
