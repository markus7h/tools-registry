#!/usr/bin/env bash
set -euo pipefail

: "${TOOLS_RUN_DIR:?TOOLS_RUN_DIR not set}"

MODE="${INPUT_MODE:-check}"
KIND="${INPUT_KIND:-all}"
ASSETS="$(dirname "$0")/assets"
# Hooks liegen MIT in assets/ (nicht im Repo-Root): ongerufen aus der Registry
# läuft dieses Script aus dem Plugin-Cache, und dort gibt es keinen Repo-Root
# oberhalb — ein ../../hooks wäre still leer (der Hook war deshalb nie deployed).
HOOKS_SRC="$ASSETS/hooks"
AGENTS_DST="$HOME/.claude/agents"
SKILLS_DST="$HOME/.claude/skills"
HOOKS_DST="$HOME/.claude/hooks"
OPENCODE_PLUGIN_DST="$HOME/.config/opencode/plugin"
OPENCODE_DIR="$HOME/.config/opencode"
SETTINGS="$HOME/.claude/settings.json"
REPORT="${TOOLS_RUN_DIR}/report.txt"

: > "$REPORT"
changed=false
applied=false
registration_pending=false

# Vergleicht src->dst, schreibt im apply-Modus. Setzt 'changed' bei Abweichung.
process_file() {
  local src="$1" dst="$2" label="$3"
  if [[ ! -f "$dst" ]]; then
    echo "NEU      $label" >> "$REPORT"; changed=true
  elif ! cmp -s "$src" "$dst"; then
    echo "GEAENDERT $label" >> "$REPORT"; changed=true
  else
    echo "gleich   $label" >> "$REPORT"
  fi
  if [[ "$MODE" == "apply" ]]; then
    mkdir -p "$(dirname "$dst")"
    cp "$src" "$dst"
  fi
}

want() { [[ "$KIND" == "all" || "$KIND" == "$1" ]]; }

if want agents && [[ -d "$ASSETS/agents" ]]; then
  for src in "$ASSETS/agents"/*.md; do
    [[ -f "$src" ]] || continue
    name="$(basename "$src")"
    process_file "$src" "$AGENTS_DST/$name" "agents/$name"
  done
fi

if want skills && [[ -d "$ASSETS/skills" ]]; then
  while IFS= read -r -d '' src; do
    rel="${src#"$ASSETS/skills/"}"
    process_file "$src" "$SKILLS_DST/$rel" "skills/$rel"
  done < <(find "$ASSETS/skills" -type f -print0)
fi

# Hooks: beide Clients aus assets/hooks, Ziel ist jeweils ein stabiler Pfad.
if want hooks; then
  # Claude Code: Datei + Registrierung in settings.json.
  if [[ -f "$HOOKS_SRC/tool-discovery.sh" ]]; then
    process_file "$HOOKS_SRC/tool-discovery.sh" "$HOOKS_DST/tool-discovery.sh" "hooks/tool-discovery.sh"
    [[ "$MODE" == "apply" ]] && chmod +x "$HOOKS_DST/tool-discovery.sh"
    # Datei allein reicht nicht — der Hook muss in settings.json registriert sein.
    if ! grep -q "tool-discovery.sh" "$SETTINGS" 2>/dev/null; then
      registration_pending=true
    fi
  fi
  # opencode: die Datei in ~/.config/opencode/plugin/ IST die Registrierung —
  # opencode lädt den Ordner automatisch, kein Config-Eintrag und kein Neustart.
  # Jedes assets/hooks/*.ts ist ein opencode-Plugin (tool-discovery, idle-compact …).
  for src in "$HOOKS_SRC"/*.ts; do
    [[ -f "$src" ]] || continue
    name="$(basename "$src")"
    process_file "$src" "$OPENCODE_PLUGIN_DST/$name" "plugin/$name"
  done
fi

# opencode-TUI-Plugins (z.B. ponytail-footer): je ein Ordner nach ~/.config/opencode/<name>/.
# Anders als plugin/ lädt opencode TUI-Plugins nur, wenn sie in cli.json stehen.
tui_pending=""
if want tui && [[ -d "$ASSETS/opencode-tui" ]]; then
  for dir in "$ASSETS/opencode-tui"/*/; do
    name="$(basename "$dir")"
    while IFS= read -r -d '' src; do
      rel="${src#"$ASSETS/opencode-tui/"}"
      process_file "$src" "$OPENCODE_DIR/$rel" "opencode/$rel"
    done < <(find "$dir" -type f -print0)
    grep -q "\"./$name\"" "$OPENCODE_DIR/cli.json" 2>/dev/null || { tui_pending+=" ./$name"; registration_pending=true; }
  done
fi

[[ "$MODE" == "apply" ]] && applied=true

cat > "${TOOLS_RUN_DIR}/outputs.json" << EOF
{
  "changed": ${changed},
  "applied": ${applied},
  "registration_pending": ${registration_pending}
}
EOF

echo "tools-hook-install (mode=$MODE, kind=$KIND)"
echo "  agents -> $AGENTS_DST"
echo "  skills -> $SKILLS_DST"
echo "  hooks  -> $HOOKS_DST"
echo "  plugin -> $OPENCODE_PLUGIN_DST (opencode, wird automatisch geladen)"
cat "$REPORT"
if [[ "$MODE" != "apply" && "$changed" == "true" ]]; then
  echo "Hinweis: mode=apply ausfuehren, um die Aenderungen zu schreiben."
fi
if [[ -n "$tui_pending" ]]; then
  echo "AKTION ERFORDERLICH: in $OPENCODE_DIR/cli.json unter \"plugins\" ergaenzen:$tui_pending"
fi
if [[ "$registration_pending" == "true" ]] && ! grep -q "tool-discovery.sh" "$SETTINGS" 2>/dev/null && want hooks; then
  cat <<EOF
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
AKTION ERFORDERLICH: tool-discovery-Hook ist deployt, aber noch NICHT in
settings.json registriert. Diesen Block unter hooks.UserPromptSubmit einfuegen:

  { "matcher": "", "hooks": [ { "type": "command",
    "command": "${HOOKS_DST}/tool-discovery.sh", "timeout": 10 } ] }

Pruefen mit:  settings-sync (mode=check)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EOF
fi
