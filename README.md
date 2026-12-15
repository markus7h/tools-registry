# tools-registry

MCP-Server, der kleine Scripts (`scripts/<name>/`) als MCP-Tools bereitstellt — mit
Run-Dirs, Pipeline-Runner und einer **zentralen Script-Registry**, sodass neue/entfernte
Scripts **ohne Neustart** verfügbar werden.

## Architektur

```
zentraler Host                                 Client (Mac etc.)
┌──────────────────────────────┐               ┌─────────────────────────────────┐
│ Registry-Server (Docker)     │   HTTP GET    │ tools-registry-Client (stdio)   │
│  = tools-registry-Container  │ ◀──────────── │  - zieht Katalog, cacht lokal   │
│  serve scripts/ über         │  Poll (5s)    │    ~/.cache/tools-registry/...  │
│  /registry + /file           │ ─────────────▶│  - registriert Tools live       │
│  Image + eigene Scripts      │   Bytes       │  - führt Scripts LOKAL aus      │
└──────────────────────────────┘               └─────────────────────────────────┘
```

- **Registry-Server** (`src/registry-server.ts`): liefert Scripts per HTTP aus. Läuft als
  Container auf einem zentralen Host und liest zwei Ebenen zu einem Katalog:
  - **mitgeliefert** (`/app/scripts`, aus dem Repo ins Image gebaut) — kommen mit jedem Release neu;
  - **eigene** (`/data/scripts`, Volume `user-scripts` oder per `SCRIPTS_DIR` ein Host-Verzeichnis,
    in dem Nutzer Scripts direkt anlegen) — überleben Releases, live ohne Rebuild.

  Gleicher Verzeichnisname → die eigene Version gewinnt. Ein frisches System läuft mit
  `docker compose up` und den mitgelieferten Scripts, ohne Klon auf dem Host.
- **MCP-Client** (`src/index.ts`, `src/registry.ts`): spiegelt den Katalog in einen lokalen
  Cache und führt von dort aus. Ein Poll-Loop (kein `fs.watch` — funktioniert nicht über SMB)
  gleicht die Tool-Liste live ab: neu → registrieren, entfernt → `remove()`, geändertes
  Manifest → re-registrieren. Das SDK sendet je Mutation `notifications/tools/list_changed`.

Identifier eines Scripts ist der **Verzeichnisname** (für Datei-Pfade); der **MCP-Tool-Name**
kommt aus `manifest.name` (das der Client lokal aus dem Cache liest).

## Konvertier-Dienst (Teil B)

Manche Tools brauchen schwere Helfer (Chromium, LibreOffice, WeasyPrint, poppler). Die würden
sonst **auf jedem Client** liegen müssen — denn Scripts laufen Client-lokal, nicht im
Registry-Container. Stattdessen bündelt ein **zustandsloser Konvertier-Dienst** (`convert-service/`,
eigener Container im selben Compose-Stack wie die Registry) diese Helfer an **einem** Ort. Die Scripts sind dann
**dünne curl-Wrapper**: lokale Datei rein → fertige Datei raus.

```
Client (Mac/Linux/…)                       zentraler Host (LAN)
run.sh = curl-Wrapper   --POST Datei-->    tools-convert (Docker)
  liest lokale Datei      ?params           chromium · libreoffice · weasyprint
  schreibt output_path   <--Bytes-----      · pandoc · poppler + stdlib-HTTP-Server
                                            tools-registry (Docker, Fileserver scripts/)
```

- **Vorteil:** Clients brauchen nur `curl` — kein Tool-Zoo pro Host, kein Snap-Confinement.
  Lokaldatei-Zugriff bleibt, weil der Wrapper lokal läuft und nur die Bytes hoch-/runterlädt.
- **Trade-off (bewusst):** Konvertierung braucht Netz zum Dienst; offline = Fehler (kein
  Local-Fallback, sonst wären die Host-Deps zurück).
- **Endpunkte** (`convert-service/server.py`, Body = rohe Datei-Bytes, Antwort = Ergebnis-Bytes):
  `POST /html_to_pdf?theme=&landscape=&wait_ms=`, `POST /md_to_pdf?design=`, `POST /docx_to_pdf`
  (Metadaten in `X-Converter`/`X-Warning`), `POST /pdf_to_text?layout=&ocr=` (Scans per Vision-Modell, siehe `convert-service/README.md`), `GET /health`.
- Diese Tools nutzen den Dienst: `html_to_pdf`, `md_to_pdf`, `docx_to_pdf`, `pdf_to_text`.

Der Dienst ist Teil von `docker-compose.registry.yml` und wird mit `./deploy-registry.sh`
ausgerollt (siehe [Deployment](#deployment--konfiguration)). Releases pushen ihn als
`magic3arkus/tools-convert` neben `magic3arkus/tools-registry` nach Docker Hub.
Endpoint: `http://<host>:3459` (Host-Port; 3458 = mykeyvault-mcp auf mystorage).

## Ein Script anlegen

`scripts/<name>/manifest.yaml` + ausführbares `exec`-Script:

```yaml
name: mein_tool            # MCP-Tool-Name (mcp__tools__mein_tool)
description: Was es tut.
exec: ./run.sh
inputs:
  scope:
    type: string           # string | number | integer | boolean
    description: "..."
    required: false
outputs:                   # optional, informativ
  report_file: { type: string, description: Pfad zum Ergebnis. }
ai_rem_entity: tool_mein_tool   # Konvention: korrespondierende ai-rem Tool-Entity
timeout_ms: 120000               # optional: eigenes Laufzeitlimit (Standard 60 s, TOOLS_SCRIPT_TIMEOUT_MS)
```

Das Exec-Script bekommt pro Input `INPUT_<NAME>` als Env-Var sowie `TOOLS_RUN_DIR`
(Schreib-Verzeichnis). Benannte Outputs werden über `<run_dir>/outputs.json` zurückgegeben.

Auf dem zentralen Host editiert (per Netz-Mount oder direkt) → die Registry liefert die Änderung
sofort aus, der Client übernimmt sie beim nächsten Poll (≤5 s) **ohne MCP-Neustart**.

### Beispiel: einen Claude-Code-Skill ausliefern

Ein Script kann Dateien beilegen (`assets/`, werden mitgespiegelt) und sie lokal installieren —
so lässt sich ein Claude-Code-Skill systemübergreifend verteilen, ohne manuelles Kopieren.
Muster: SKILL.md (+ weitere Dateien) unter `assets/` beilegen und per `mode=apply` nach
`~/.claude/skills/<name>/` schreiben (`mode=check` zeigt nur den Diff).

### Persönliche Scripts

Scripts, die nur für eine Installation taugen (eigenes Design, eigene Freigaben, eigenes
Gateway), gehören nicht ins Repo, sondern in die Ebene eigener Scripts (`SCRIPTS_DIR`,
siehe oben). Sie erscheinen im selben Katalog, überleben Releases und bleiben privat.

## Meta-Tools

- `list_scripts` — listet alle aktuell registrierten Scripts.
- `pipeline_run` — verkettet mehrere Script-Aufrufe (`${var}`-Interpolation aus `outputs_as`).

## Deployment & Konfiguration

Ohne Repo-Klon aus den Docker-Hub-Images (`magic3arkus/tools-registry`, `magic3arkus/tools-convert`):

```bash
curl -fsSLo docker-compose.yml https://raw.githubusercontent.com/markus7h/tools-registry/main/docker-compose.registry.yml
# .env: TOOLS_REGISTRY_TOKEN oder AI_REM_VERIFY_URL, optional CONVERT_TOKEN;
# OCR: OCR_URL (leer = OCR aus), OCR_MODEL (Standard general), OCR_API_KEY (Router verlangt ihn)
docker compose up -d
```

Aus dem Quellcode (Registry + Convert, `docker-compose.build.yml` als Override) auf dem zentralen Host bauen/deployen (Host via Env oder untracked
`.deploy.env` setzen — `HOST=<ssh-host> REGISTRY_REMOTE_DIR=<pfad>`, optional
`SCRIPTS_DIR=<host-pfad eigener Scripts>`, `AI_REM_VERIFY_URL=…`; Werte werden in der
Remote-`.env` ergänzt, nie überschrieben):

```bash
HOST=my-host ./deploy-registry.sh   # tsc → scp → docker compose up -d --build (Registry + Convert)
# Endpoint: http://<host>:3457  (/health, /registry, /registry/file)
```

Jeder Zugriff, der die Auth passiert hat, steht auf stderr: der ai-rem-Gerätetoken mit dem
Namen, den ai-rem meldet, der geteilte Token als `service`, ohne Auth-Modus als `-`.

```
[tools-registry] access user=markus aktion=catalog
[tools-registry] access user=service aktion=file item=docx-to-pdf
```

Der Katalog-Poll (alle 5 s) meldet nur die erste Antwort je (Nutzer, Katalogversion),
abgelehnte Zugriffe bleiben ungeprotokolliert — sonst läuft ein falsch bestückter Client
das Protokoll voll.

Client: als Plugin `tools@tools-registry` einrichten (siehe
[Setup: tools-Server als Plugin](#setup-tools-server-als-plugin-statt-direktem-mcp-eintrag)) —
`registry_url` setzt den Registry-Modus, das Token kommt zur Laufzeit über `ai-rem run`.

### Relevante Env-Variablen

| Variable | Wirkung |
|---|---|
| `TOOLS_REGISTRY_URL` | aktiviert den Registry-Client (Katalog-Quelle). Ungesetzt → lokales `scripts/`. |
| `AI_REM_VERIFY_URL` | Server: prüft Bearer-Tokens bei ai-rem (`http://<ai-rem>:3456/api/token/verify`). Jede Person nutzt ihren ai-rem-Gerätetoken; `ai-rem token revoke` sperrt auch die Registry (Cache 60 s). Ist ai-rem nicht erreichbar, gibt es 401. Im Access-Protokoll steht der Nutzername aus der ai-rem-Antwort. |
| `TOOLS_REGISTRY_TOKEN` | Shared Bearer-Token (Übergang, parallel zu `AI_REM_VERIFY_URL` gültig). Server: alle Endpoints außer `/health` verlangen `Authorization: Bearer <token>`; ohne Token **und** ohne `AI_REM_VERIFY_URL` startet der Server nicht (lokal ohne Auth: `TOOLS_REGISTRY_ALLOW_NO_AUTH=1`). Client: hat Vorrang vor `AI_REM_TOKEN`. |
| `AI_REM_TOKEN` | Client: ai-rem-Gerätetoken als Bearer (Plugin setzt es per `ai-rem token`). |
| `TOOLS_SCRIPTS_DIR` | lokales Script-Verzeichnis (Dev-Fallback); im Registry-Server die mitgelieferte Ebene (Image: `/app/scripts`). |
| `TOOLS_USER_SCRIPTS_DIR` | Registry-Server: Ebene eigener Scripts (Image: `/data/scripts`), gewinnt bei gleichem Namen. Fehlt das Verzeichnis, gibt es nur die mitgelieferten. |
| `SCRIPTS_DIR` | compose/deploy: Host-Pfad, der als `/data/scripts` gemountet wird (Default: Volume `user-scripts`). |
| `TOOLS_CACHE_DIR` | lokaler Cache (Default `~/.cache/tools-registry/scripts`). |
| `TOOLS_SCRIPT_ENV_PASSTHROUGH` | Komma-Liste zusätzlicher Env-Vars an Scripts (Default-Whitelist: `PATH, HOME, LANG, LC_*, TMPDIR, TERM, TZ, USER, SHELL`). |
| `TOOLS_POLL_MS` | Poll-Intervall des Live-Reloads (Default `5000`). |
| `TOOLS_RUNS_DIR` | Wurzel der Run-Dirs (Default `/tmp/tools-runs`). |
| `TOOLS_SCRIPT_TIMEOUT_MS` | Hard-Timeout je Script-Ausführung (Default `60000`). |
| `TOOLS_RUN_TTL_MS` | Max-Alter eines Run-Dirs; ältere werden beim Start entfernt (Default `86400000` = 24h). |
| `PORT` / `HOST` | Registry-Server (Default `3457` / `0.0.0.0`). |
| `TOOLS_CONVERT_URL` | Basis-URL des Konvertier-Dienstes für die curl-Wrapper (Default `http://192.168.2.15:3459`). Override braucht Eintrag in `TOOLS_SCRIPT_ENV_PASSTHROUGH`. |
| `TOOLS_CONVERT_TOKEN` | Bearer-Token, das die Wrapper an den Dienst schicken (muss `CONVERT_TOKEN` des Dienstes entsprechen). |
| `CONVERT_TOKEN` / `CONVERT_PORT` | Konvertier-Dienst: optionales Bearer-Token (leer = aus) / Host-Port (Default `3459`; 3458 belegt). |

> **Sicherheit:** Der Client führt Katalog-Scripts **lokal aus** — die Registry darf daher nur im
> vertrauenswürdigen LAN erreichbar sein, nie auf einem öffentlichen Interface. `HOST` auf die
> LAN-IP statt `0.0.0.0` binden und `AI_REM_VERIFY_URL` (oder `TOOLS_REGISTRY_TOKEN`) setzen. (Katalog-Integrität per
> Signatur ist bewusst nicht implementiert — Upgrade-Pfad, falls die Registry je außerhalb des
> LAN läuft.)

## Discovery-Hook (Claude Code und opencode)

`scripts/tools-hook-install/assets/hooks/tool-discovery.sh` (Python,
Claude-Code-`UserPromptSubmit`) und `…/tool-discovery.ts` (opencode-Plugin) sind zwei
dünne Clients desselben Verfahrens: sie schicken den Prompt an den
ai-rem-`/discover`-Endpoint und injizieren dessen Antwort als Kontext, damit passende
Tools/Playbooks genutzt werden statt Eigenlösungen zu bauen:

- **`<tools-first>`** — die Kernregel *Registry vor Eigenbau*. Kommt in **jedem** Prompt
  (opencode: jedem Model-Call), auch ohne Treffer: kein Keyword-Treffer heisst nicht
  «kein Tool».
- **`<routines>`** — gepinnte Meta-Regeln aus ai-rem (unabhängig vom Keyword-Match).
  Beim **ersten** Prompt einer Session und danach alle `ROUTINES_EVERY` (10) Prompts —
  bei jedem Prompt waren sie ~1.800 Zeichen Wiederholung, über eine 20-Prompt-Session
  rund 13.600 Token. Der Zähler liegt pro `session_id` in `$XDG_RUNTIME_DIR`;
  ohne `session_id` oder bei Schreibfehler werden sie ausgegeben (lieber redundant
  als regelfrei).
- **`<available-tools>` / `<relevant-knowledge>`** — relevanz-gematchte Treffer,
  je höchstens `MAX_HITS` (5) Einträge, Summaries auf `SUMMARY_LEN` (120) Zeichen gekürzt.
- **`<active-context>` / `<context-uncertain>`** — der aufgelöste privat/work-Kontext.

Endpoint + Bearer-Token kommen aus der **ai-rem-Client-Konfiguration**
(`~/.config/ai-rem/client.json` + `keyring/device-token`) — dieselbe Quelle wie die
ai-rem-CLI. `~/.claude.json` ist Legacy-Fallback, `AI_REM_DISCOVER_URL`,
`AI_REM_ENDPOINT` und `AI_REM_TOKEN` übergreifen. (Wer nur `~/.claude.json` liest,
hängt auf Systemen ohne ai-rem-Eintrag einen Hook ab, der ins Leere läuft.)

Der **privat/work-Kontext** wird hybrid bestimmt:

1. Override `~/.claude/.active-context` (Inhalt `work` oder `private`) — höchste Priorität.
2. sonst `cwd` gegen `~/.claude/context-map.json` (Pfad-Präfixe → Kontext, längster Treffer gewinnt).
3. kein Treffer → `private` + `<context-uncertain>`-Marker.

`~/.claude/context-map.json` (Beispiel):

```json
{ "work": ["/pfad/zu/work-root"], "private": ["/Users/<user>", "/pfad/zu/privat-root"] }
```

Beide Hooks sind fail-silent: Netzfehler, leerer Prompt und Ausnahmen bleiben still und
blockieren den Prompt nie. **Fehlt aber die ai-rem-Konfiguration**, ist der Hook
dauerhaft inaktiv — dann kommt `<tools-discovery-inaktiv>` in den Kontext (opencode:
einmal pro Session). Ein stiller Hook fällt nämlich nie auf: der Claude-Hook lief so
monatelang ins Leere.

Der opencode-Teil nutzt zwei Hooks, weil opencode beides trennt —
`session.hook("prompt")` liefert Prompt-Text und Session-ID bei der Admission (hier
läuft der `/discover`-Roundtrip), `session.hook("context")` setzt bei jedem Model-Call
nur die feste `<tools-first>`-Regel in `event.system`. Die wechselnden Blöcke (Treffer,
Routinen, Kontext) merkt sich der `prompt`-Hook pro Message-ID (auch in
`~/.cache/ai-rem/opencode-discovery/<session>.json`). Der `context`-Hook hängt jeden Block
bei jedem Model-Call an **seine** User-Nachricht in `event.messages`. Das Modell sieht
ihn, in der Session-History und der TUI erscheint er nicht. Grund: Der System-Prompt
steht vor der ganzen History. Ein pro Prompt wechselnder Block dort machte den KV-Cache
lokaler Modelle ungültig, und jede neue Nachricht las die komplette Session neu ein
(200k Token = 3–5 min auf mystudio). Fest an der Nachricht bleibt der Prefix stabil.

### Ausrollen & Registrieren

`tools_hook_install` (kind `hooks` oder `all`, `mode=apply`) kopiert `tool-discovery.sh`
an den **stabilen Pfad** `~/.claude/hooks/tool-discovery.sh` und das opencode-Pendant
nach `~/.config/opencode/plugin/tool-discovery.ts` — so hängt `settings.json` nicht mehr
am Repo-Checkout-Pfad (`/Volumes` vs `/home`, Repo-Umbenennungen). Jedes `assets/hooks/*.ts`
landet so als opencode-Plugin in `~/.config/opencode/plugin/`.

### Idle-Compaction für opencode

`assets/hooks/idle-compact.ts` bildet Claude Codes eingebautes `idleCompaction` nach:
60 Minuten nach dem letzten Turn wird die Session kompaktiert, wenn der Kontext
mindestens 60 % des Modellfensters belegt (`limit.context` des Modells). Der Cache ist dann
ohnehin kalt; die Zusammenfassung spart beim nächsten Prompt das Neu-Einlesen der ganzen
History. `IDLE_COMPACT_MIN` und `IDLE_COMPACT_PCT` ändern die Werte, `0` schaltet ab.
Läuft ein Turn oder wartet ein neuer Prompt, passiert nichts. Nur opencode 2.x.

Die Quelldateien dafür liegen in `assets/hooks/` (wie agents und skills), nicht im
Repo-Root: aus der Registry läuft das Script aus dem Plugin-Cache, wo es keinen
Repo-Root oberhalb gibt — ein `../../hooks` wäre dort still leer, und der Lauf meldete
`changed:false`, ohne irgendetwas verglichen zu haben.

**opencode braucht keine Registrierung** — `~/.config/opencode/plugin/` wird
automatisch geladen, kein Config-Eintrag und kein Neustart. Prüfen:
`opencode run "welches Tool wandelt markdown in ein pdf?"` nennt `tool_md_to_pdf`,
dann injiziert der Hook.

### opencode-TUI: ponytail-Footer

`tools_hook_install` (kind `tui` oder `all`) deployt
`assets/opencode-tui/ponytail-footer/tui.tsx` nach `~/.config/opencode/ponytail-footer/`.
Das TUI-Plugin zeigt den aktiven ponytail-Modus (`off`/`lite`/`full`/`ultra`) als
`🐴 <modus>` im Prompt-Footer; es liest `~/.config/opencode/.ponytail-active`, die das
ponytail-opencode-Plugin schreibt, und reagiert per `fs.watch` auf Änderungen.
Anders als `plugin/` lädt opencode TUI-Plugins nur über `~/.config/opencode/cli.json`
(`"plugins": ["./ponytail-footer"]`); fehlt der Eintrag, meldet der Lauf
AKTION ERFORDERLICH.

Die **Registrierung** in `~/.claude/settings.json` unter `hooks.UserPromptSubmit` bleibt
ein einmaliger manueller Schritt (der Installer editiert bewusst keine fremden Hook-Arrays).
Ist der Hook deployt, aber noch nicht registriert, gibt der Lauf einen prominenten
`AKTION ERFORDERLICH`-Block mit fertigem JSON aus (`registration_pending: true`). Zu
registrierender Block:

```json
{ "matcher": "", "hooks": [ { "type": "command",
  "command": "/Users/<user>/.claude/hooks/tool-discovery.sh", "timeout": 10 } ] }
```

Absoluter Pfad (kein `~`), da der Hook via `/bin/sh` läuft. `settings-sync` (`mode=check`)
meldet das fehlende `UserPromptSubmit`-Event fortlaufend, bis registriert.

Zum Angleichen **zweier Systeme** (Plugins + Marketplaces, inkl. Plugin-Hooks) dient
`env-align` — `check`/`apply` gegen eine Referenz (SSH-Host oder `settings.json`),
siehe `scripts/env-align/README.md`.

## MCP-Katalog (Plugin-Marketplace)

Dieses Repo ist zusätzlich ein nativer **Claude-Code-Plugin-Marketplace** — ein Katalog
aller eigenen MCP-Server, aus dem sich jeder Server mit einem Kommando in den passenden
Scope installieren lässt. Struktur getrennt vom Script-Registry-Teil:

- `.claude-plugin/marketplace.json` — der Katalog (Marketplace-Name `tools-registry`).
- `plugins/<name>/.claude-plugin/plugin.json` — ein Plugin = ein MCP-Server. Hosts, Tokens
  und Pfade sind ausschließlich `userConfig`-Platzhalter bzw. (ai-rem, mykeyvault) CLI-Wrapper → **keine Secrets im Repo**.

Der Katalog ersetzt nicht die Regel „MCP minimal pro Repo": global bleibt schlank,
projektspezifische Server werden per `--scope project` on-demand gezogen.

```bash
claude plugin marketplace add markus7h/tools-registry   # oder lokaler Pfad
claude plugin install doc-graph@tools-registry --scope project       # Token via ai-rem svc pair
```

Die Plugins `ai-rem` und `mykeyvault` (ab 2.0.0) brauchen **keine Tokens im Plugin-Dialog**:
sie starten die stdio-Wrapper der ai-rem-CLI (`ai-rem mcp-proxy`, `ai-rem vault-mcp`), die
Geräte-Token (OS-Keychain) und Vault-Zugang (`/api/client-config`) selbst auflösen.
Voraussetzungen: ai-rem ≥ 1.7.0 (`ai-rem install` bzw. `ai-rem update`), Geräte-Token im
Keychain (Kopplung oder `ai-rem token --store`) und `~/.local/bin` im `PATH` (dort liegt der
`ai-rem`-Shim; Plugin-Manifeste expandieren `~`/`${HOME}` nicht).

**Start über `/bin/sh`:** Alle Plugins starten mit `/bin/sh -c 'cd "$HOME" && exec "$0" "$@"' …`.
Claude Code startet stdio-Server mit dem Projektordner als cwd; liegt der auf einem SMB-Share,
dauerte der Start ~28 s und lief in den Connect-Timeout (#34). Die Shell wechselt vorher nach
`$HOME`; bei `tools` setzt sie zusätzlich `AI_REM_TOKEN`.

**Windows:** Claude Code führt stdio-Server dort über `cmd.exe` aus, und `cmd` löst `/bin/sh` als
`<Laufwerk>:\bin\sh` auf. Fehlt die Datei, scheitert jedes Plugin sofort mit `CONNECTION_CLOSED`
(MCP-Log: „Das System kann den angegebenen Pfad nicht finden“). Das ai-rem-Setup legt ab
**ai-rem 1.24.0** `%SystemDrive%\bin\sh.cmd` an (Weiterleitung an das `sh.exe` von Git for
Windows) und den POSIX-Shim `~/.local/bin/ai-rem`, weil `sh` die `ai-rem.cmd` nicht per `exec`
starten kann (markus7h/ai-rem#287). Voraussetzung ist Git for Windows. `cmd` löst `/bin/sh`
relativ zum Laufwerk des Projektordners auf: Projekte auf einem anderen Laufwerk brauchen dort
ebenfalls `\bin\sh.cmd`.

```bash
claude plugin install ai-rem@tools-registry --scope user      # ohne --config
claude plugin install mykeyvault@tools-registry --scope user
```

`doc-graph` und `case-assist` (ab 2.0.0) laufen genauso über die CLI: `ai-rem svc proxy <name>`
liest den Token des Dienstes aus dem Keychain (Konto `svc-<name>`). Voraussetzung ist ai-rem
≥ 1.12.0; einmalig pro Gerät koppeln:

```bash
ai-rem svc pair doc-graph --url https://docgraph.lan        # Freigabe im Browser
ai-rem svc pair case-assist --url https://case-assist.lan
```

`userConfig.url` ist die https-Basis ohne `/mcp`.

**Migration von 1.x:** alte `userConfig`-Werte (`url`, `token`, `dist`) unter `pluginConfigs`
in `~/.claude/settings.json` löschen (der Token stand dort im Klartext) und das alte Token
rotieren. Ein parallel von `ai-rem install` in `~/.claude.json` eingetragener
`mcpServers.ai-rem`/`mykeyvault` dupliziert das Plugin — nur eine der beiden Varianten nutzen.

`tools` (ab 1.5.0) und `paperless` (ab 1.2.0) halten ihr Secret ebenfalls nicht mehr im
Plugin-Dialog: `ai-rem run --secret "<vault-item>=<ENV>" -- node …` holt es bei jedem Start aus
[mykeyvault](https://github.com/markus7h/mykeyvault) (Items „tools-registry api token“ bzw.
„paperless-token“, Namen stehen fest im Manifest) und startet den lokalen Server damit. Ohne
Vault-Zugang startet der Server nicht (CONNECTION_CLOSED, Grund im MCP-Log) statt still ohne
Token zu laufen. Voraussetzungen: ai-rem-Client mit `run` (ab dem nächsten ai-rem-Release;
`ai-rem update`) und ein **Admin**-Geräte-Token, denn nur das bekommt Vault-Zugang über
`/api/client-config`. Neuen Server
ergänzen: `plugins/<name>/.claude-plugin/plugin.json` anlegen + Eintrag in `marketplace.json`,
dann `claude plugin marketplace update tools-registry`.

### Skill `tools-registry` (Tool-Katalog als Trigger)

Das Plugin `tools` liefert zusätzlich den Skill `tools-registry` mit
(`plugins/tools/skills/tools-registry/SKILL.md`): ein generierter Katalog aller
registrierten Tools, dessen Skill-Description bei jedem Prompt gematcht wird — Claude wird
so aktiv an die vorhandenen Tools erinnert, statt Bash-/Ad-hoc-Eigenlösungen zu bauen.

Die SKILL.md wird **nicht von Hand gepflegt**, sondern aus `scripts/*/manifest.yaml`
generiert (`npm run gen:skill`, läuft automatisch in `deploy-registry.sh`). Nach einer
Manifest-Änderung: generieren, committen, dann verteilt `claude plugin update` den Skill
mit dem Plugin.

### Setup: tools-Server als Plugin (statt direktem MCP-Eintrag)

Der `tools`-MCP-Server läuft als Plugin `tools@tools-registry`, **nicht** als direkter
`mcpServers`-Eintrag in `~/.claude.json` — nur so wird der Skill mitverteilt. Der Server
liegt gebündelt im Plugin (`plugins/tools/server/index.mjs`, eine Datei ohne
`node_modules`); auf dem Rechner braucht es nur `node` ≥ 20, keinen Klon und keinen Build:

```bash
claude plugin marketplace add markus7h/tools-registry
claude plugin install tools@tools-registry --scope user \
  --config registry_url=http://<registry-host>:3457   # Token kommt per ai-rem run aus mykeyvault
claude mcp remove tools -s user   # alten Direkt-Eintrag entfernen, sonst läuft der Server doppelt
```

Update-Flow nach Script-/Manifest-Änderung:

```bash
npm run gen:skill                              # oder ./deploy-registry.sh (macht es mit)
git commit -am "…"
claude plugin update tools@tools-registry      # neue Session → Skill + Server aktuell
```

> **Bundle mitcommitten:** Nach jeder `src/`-Änderung `npm run build` (erzeugt auch
> `plugins/tools/server/index.mjs`), Bundle committen und die Plugin-Version anheben —
> sonst verteilt `claude plugin update` den alten Server-Code. Die Plugin-Config `dist`
> aus Versionen < 1.3 und `token` aus Versionen < 1.5 sind überflüssig und können aus
> `pluginConfigs` gelöscht werden (der alte `sensitive`-Wert bleibt verwaist im Keychain).

### opencode: Katalog per `opencode_sync`

opencode kennt keinen Plugin-Marketplace. Das Script `opencode_sync` (`scripts/opencode-sync/`)
übersetzt die `mcpServers` der Plugins in `mcp`-Einträge einer `opencode.json` — global
(`~/.config/opencode/opencode.json`) oder pro Projekt (`target=<projekt>/opencode.json`).
Hat die Ziel-Datei schon `mcp.servers` (opencode 2.x), wird dort geschrieben, sonst flach
(von 1.x und 2.x gelesen). `ai-rem` und `mykeyvault` richtet weiterhin `ai-rem install` ein.
`${CLAUDE_PLUGIN_ROOT}` (Plugin `tools`) zeigt bei lokaler `source` auf den Klon, sonst auf
die in Claude Code installierte Plugin-Version.

Werte für `${user_config.*}` in `~/.config/opencode/tools-registry.json` (sonst Claude-Code-
`pluginConfigs`, sonst Default). Geheime Felder als `{file:…}`/`{env:…}`-Referenz; ein
Klartextwert wird in `<ziel-dir>/secrets/<plugin>.<feld>` (chmod 600) abgelegt und referenziert.

**Kein festgepinnter Versionspfad:** lokale Server aus dem Plugin-Cache landen nicht als
`…/tools/1.5.1/server/index.mjs` in der `opencode.json`, sondern als generierter Launcher
`~/.local/bin/opencode-mcp-<server>` (chmod 700), der `ROOT` bei jedem Start auf die höchste
installierte Version setzt. Grund: `claude plugin update` schreibt nur
`~/.claude/plugins/installed_plugins.json` um — eine festgeschriebene Version liefe still
gegen den alten Server und bräche mit ENOENT, sobald der alte Ordner weggeräumt wird.
`mode=check` meldet einen fehlenden oder veralteten Launcher, `mode=apply` schreibt ihn
(vor der Config, damit sie nie auf ein fehlendes Skript zeigt). Unter Windows
(`os.name == "nt"`) bleibt der aufgelöste Pfad in der Config stehen — der Launcher ist ein
`/bin/sh`-Skript und `~/.local/bin` existiert dort nicht.

```json
{ "plugins": {
    "paperless":    { "dist": "/pfad/paperless-mcp/dist/index.js", "url": "https://paperless" },
    "paperless-ai": { "dist": "/pfad/paperless-ai/mcp/dist/index.js",
                      "_environment": { "NODE_EXTRA_CA_CERTS": "/pfad/caddy-root.crt" } } } }
```

Aufruf über den `tools`-MCP (`mode=check` zeigt den Diff, `mode=apply` schreibt mit Backup),
danach opencode neu starten.

## Build

```bash
npm install
npm run build      # tsc → dist/ (dist/index.js, dist/registry-server.js)
                   # + esbuild → plugins/tools/server/index.mjs (Plugin-Bundle, wird committet)
```

## Verwandte Projekte

- [ai-rem](https://github.com/markus7h/ai-rem) — Langzeit-Gedächtnis als Knowledge-Graph-MCP. Pro Script wird per `ai_rem_entity`-Konvention eine `Tool`-Entity gepflegt, damit der Katalog auffindbar bleibt.
- [mykeyvault](https://github.com/markus7h/mykeyvault) — self-hosted Secrets-Vault (Vaultwarden + REST/MCP). Script-Secrets werden über die mykeyvault-vault-api bezogen, statt sie in Scripts oder Configs abzulegen.
