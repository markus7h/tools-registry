/** @jsxImportSource @opentui/solid */
// Zeigt den ponytail-Modus (off/lite/full/ultra) im Prompt-Footer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSignal } from "solid-js";

// Gleiche Datei, die das ponytail-opencode-Plugin schreibt.
const FILE = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", ".ponytail-active");

const read = () => {
  try {
    return fs.readFileSync(FILE, "utf8").trim() || "off";
  } catch {
    return "off";
  }
};

export default {
  id: "magic3.ponytail-footer",
  async setup(api) {
    const [mode, setMode] = createSignal(read());
    // Footer-Repaints rufen render nicht neu auf, daher Datei-Event statt Polling.
    fs.watch(path.dirname(FILE), (_, name) => name === path.basename(FILE) && setMode(read())).unref?.();
    api.ui.slot({
      append: "prompt.footer",
      render: () => (
        // fg explizit: ohne Farbe ist der Text im Footer unsichtbar.
        <text flexShrink={0} wrapMode="none" fg="#000000">
          🐴 <span style={{ fg: "#a0a0a0" }}>{mode()}</span>
        </text>
      ),
    });
  },
};
