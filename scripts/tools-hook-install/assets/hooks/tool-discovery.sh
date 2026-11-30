#!/usr/bin/env python3
"""
UserPromptSubmit hook for Claude Code.

Dünner Client: schickt den rohen Prompt an den ai-rem /discover REST-Endpoint.
Keyword-Extraktion, Suche, Kategorisierung und Caching laufen server-seitig
(ein Round-Trip statt MCP-Handshake). Die Antwort liefert:
  - tools/playbooks/knowledge → relevanz-gematcht (Keywords/Semantik)
  - routines                  → gepinnte Meta-Regeln, IMMER (unabhängig vom Match)

Der Hook löst den privat/work-Kontext HYBRID auf (Override-Datei → context-map.json
gegen cwd → sonst 'private' + Unsicherheits-Marker) und sendet ihn an /discover,
damit kontext-abhängige Regeln (Default-Design etc.) richtig gefiltert werden.

Endpoint + Bearer-Token kommen aus der ai-rem-Client-Konfiguration (~/.config/ai-rem/
client.json + keyring), dieselbe Quelle wie die ai-rem-CLI; ~/.claude.json nur noch
Legacy-Fallback (früher hart auf 127.0.0.1:3456 ohne Auth → lief ins Leere / 401).

Gegenstück für opencode: tool-discovery.ts (gleiche Blöcke, gleicher Endpoint).

Bei Treffern werden <available-tools>/<routines>/<context-uncertain>-Blöcke auf
stdout geschrieben, die Claude als Kontext injiziert bekommt; <tools-first> (Kernregel
'Registry vor Eigenbau') steht immer vorn. Stille bei Fehler oder leerem Prompt.
Niemals exit != 0, damit ein defekter Hook den Prompt nicht blockt.
"""

import hashlib
import json
import os
import sys
import urllib.error
import urllib.request

TIMEOUT = 3.0
MAX_HITS = 5
SUMMARY_LEN = 120
ROUTINES_EVERY = 10
HOME = os.path.expanduser("~")
AIREM_CLIENT_JSON = os.path.join(HOME, ".config", "ai-rem", "client.json")
AIREM_KEYRING = os.path.join(
    HOME, ".config", "ai-rem", "keyring", os.environ.get("AI_REM_KEYCHAIN_ACCOUNT", "device-token"))
CLAUDE_JSON = os.path.join(HOME, ".claude.json")
CONTEXT_MAP = os.path.join(HOME, ".claude", "context-map.json")
ACTIVE_CONTEXT = os.path.join(HOME, ".claude", ".active-context")

# Kernregel: identischer Wortlaut wie tool-discovery.ts, nur mit den
# Tool-Namen, die Claude Code sieht (opencode findet sie ueber search(...)).
TOOLS_FIRST = (
    "<tools-first>Vor jedem Eigenbau (Bash, Write, Edit, neues Script) zuerst die "
    "Tools-Registry pruefen: tools.list_scripts, Ausfuehren ueber tools.run_script — "
    "ein vorhandenes Tool schlaegt jede Eigenloesung.</tools-first>")

# identischer Wortlaut wie tool-discovery.ts
NO_CONFIG = (
    "<tools-discovery-inaktiv>Keine ai-rem-Konfiguration (~/.config/ai-rem/client.json "
    "+ keyring) — der Discovery-Hook ist inaktiv, es fehlen Registry-Treffer und "
    "gepinnte Routinen. Pruefen mit: ai-rem status, ai-rem doctor.</tools-discovery-inaktiv>")


def emit(text: str) -> None:
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def _json_at(path: str, *keys: str) -> str:
    """Wert aus einer JSON-Datei, '' bei jedem Fehler (der Hook darf nie krachen)."""
    try:
        with open(path) as f:
            node = json.load(f)
        for k in keys:
            node = node[k]
        return node if isinstance(node, str) else ""
    except Exception:
        return ""


def _airem_conf() -> tuple[str, str]:
    """(discover_url, auth_header) aus Env/ai-rem-Client-Konfiguration ableiten.

    URL-Quelle: AI_REM_DISCOVER_URL > AI_REM_ENDPOINT > ai-rem client.json
    (endpoint) > claude.json ai-rem.url, jeweils '/mcp'→'/discover'.
    Token: AI_REM_TOKEN > ai-rem-Keyring (keyring/device-token) > claude.json
    Bearer-Header. Der Keyring ist seit ai-rem 1.7 die kanonische Quelle;
    claude.json enthaelt auf vielen Systemen gar keinen ai-rem-Eintrag — wer nur
    dort sucht, haengt einen ins Leere laufenden Hook ab.
    """
    url = os.environ.get("AI_REM_DISCOVER_URL", "")
    if not url:
        base = (os.environ.get("AI_REM_ENDPOINT", "")
                or _json_at(AIREM_CLIENT_JSON, "endpoint")
                or _json_at(CLAUDE_JSON, "mcpServers", "ai-rem", "url"))
        if base:
            base = base.rstrip("/")
            url = base[:-4] + "/discover" if base.endswith("/mcp") else base + "/discover"
    tok = os.environ.get("AI_REM_TOKEN", "")
    if not tok:
        try:
            with open(AIREM_KEYRING) as f:
                tok = f.read().strip()
        except Exception:
            tok = ""
    auth = f"Bearer {tok}" if tok else _json_at(
        CLAUDE_JSON, "mcpServers", "ai-rem", "headers", "Authorization")
    return url, auth


def _resolve_context(cwd: str) -> tuple[str, bool]:
    """Hybrid: (context, certain). Override-Datei → context-map gegen cwd →
    sonst 'private' + certain=False (Unsicherheits-Marker)."""
    # 1) Expliziter Session-Override
    try:
        val = open(ACTIVE_CONTEXT).read().strip().lower()
        if val in ("work", "private"):
            return val, True
    except Exception:
        pass
    # 2) cwd gegen context-map (längster Präfix-Treffer gewinnt)
    cwd = os.path.realpath(cwd or os.getcwd())
    try:
        with open(CONTEXT_MAP) as f:
            cmap = json.load(f)
    except Exception:
        cmap = {}
    best_ctx, best_len = "", -1
    for ctx in ("work", "private"):
        for root in cmap.get(ctx, []):
            root = os.path.realpath(os.path.expanduser(root))
            if (cwd == root or cwd.startswith(root + os.sep)) and len(root) > best_len:
                best_ctx, best_len = ctx, len(root)
    if best_ctx:
        return best_ctx, True
    # 3) Unklar → privat annehmen, aber markieren
    return "private", False


def _routines_due(session_id: str) -> bool:
    """Routines beim ersten Prompt einer Session ausgeben, danach alle
    ROUTINES_EVERY Prompts erneut, damit sie in langen Sessions nicht wegrutschen.

    Ohne session_id oder bei Schreibfehler: True -- lieber redundant als regelfrei.
    """
    if not session_id:
        return True
    key = hashlib.sha256(session_id.encode()).hexdigest()[:32]
    d = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), f"claude-routines.{os.getuid()}")
    f = os.path.join(d, key)
    try:
        n = int(open(f).read().strip()) + 1
    except Exception:
        n = 0
    try:
        os.makedirs(d, mode=0o700, exist_ok=True)
        with open(f, "w") as fh:
            fh.write(str(n))
    except OSError:
        return True
    return n % ROUTINES_EVERY == 0


def discover(url: str, auth: str, prompt: str, context: str) -> dict:
    body = json.dumps({"prompt": prompt, "context": context, "max_hits": MAX_HITS}).encode()
    headers = {"Content-Type": "application/json"}
    if auth:
        headers["Authorization"] = auth
    req = urllib.request.Request(url, data=body, method="POST", headers=headers)
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def main() -> None:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return

    prompt = (payload.get("prompt") or "").strip()
    if len(prompt) < 5:
        return

    url, auth = _airem_conf()
    if not url or not auth:
        # Ohne Konfiguration ist der Hook dauerhaft inaktiv — ohne Hinweis fiel das
        # nie auf: er lief monatelang still ins Leere.
        emit(TOOLS_FIRST + "\n" + NO_CONFIG)
        return

    context, certain = _resolve_context(payload.get("cwd", ""))

    try:
        data = discover(url, auth, prompt, context)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError):
        return

    tools = data.get("tools", [])
    playbooks = data.get("playbooks", [])
    knowledge = data.get("knowledge", [])
    routines = data.get("routines", [])

    keywords = ", ".join(data.get("keywords", []))
    # Kernregel und Kontext-Status kommen IMMER — die Regel muss auch dastehen,
    # wenn kein Keyword getroffen hat. Kein Treffer heisst nicht 'kein Tool'.
    lines = [TOOLS_FIRST]

    # Kontext-Status zuerst — steuert kontext-abhängige Defaults (Design etc.).
    if certain:
        lines.append(f"<active-context>{context}</active-context>")
    else:
        lines.append(
            "<context-uncertain>Kontext privat/work nicht eindeutig — 'private' "
            "angenommen. Vor kontext-abhängigen Defaults (Design, Git-Account, "
            "Deploy-Ziel) bestätigen.</context-uncertain>")

    if routines and _routines_due(payload.get("session_id") or ""):
        lines.append("<routines>")
        lines.append(f"Immer geltende Regeln (ai-rem, Kontext: {context}):")
        for r in routines:
            lines.append(f"- **{r['name']}**: {r['summary']}")
        lines.append("</routines>")

    if tools or playbooks:
        lines.append("<available-tools>")
        lines.append(
            f"Aus ai-rem für deine Aufgabe relevant (Keywords: {keywords}) — "
            "bevorzuge diese gegenüber Bash-/Edit-/Write-Eigenlösungen:")
        for h in playbooks[:MAX_HITS]:
            lines.append(f"- [Playbook] **{h['name']}** — {h['summary'][:SUMMARY_LEN].rstrip()}")
        for h in tools[:MAX_HITS]:
            lines.append(f"- [Tool] **{h['name']}** — {h['summary'][:SUMMARY_LEN].rstrip()}")
        lines.append("</available-tools>")

    if knowledge:
        lines.append("<relevant-knowledge>")
        lines.append("Aus ai-rem relevant (Kontext, keine Tools):")
        for h in knowledge[:MAX_HITS]:
            lines.append(f"- [{h['type']}] **{h['name']}** — {h['summary'][:SUMMARY_LEN].rstrip()}")
        lines.append("</relevant-knowledge>")

    emit("\n".join(lines))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Hook darf den Prompt nie blockieren.
        pass
