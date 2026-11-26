#!/bin/sh
# Logs every hook invocation: one JSON line per event.
LOG="${HOOKLOG:-/tmp/deck-hooklog/events.jsonl}"
mkdir -p "$(dirname "$LOG")"
payload=$(cat)
ts=$(date +%s.%N)
printf '%s\n' "$payload" | jq -c --arg ts "$ts" --arg ev "$1" '{ts:($ts|tonumber), ev:$ev, sid:.session_id, hook:.hook_event_name, ntype:.notification_type, msg:.message, tool:.tool_name, reason:(.reason // .stop_reason // .error), src:.source} ' >> "$LOG" 2>/dev/null || printf '{"ts":%s,"ev":"%s","raw":"unparsable"}\n' "$ts" "$1" >> "$LOG"
printf '%s\n' "$payload" >> "${LOG%.jsonl}.raw"
exit 0
