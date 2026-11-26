#!/bin/sh
# Records every change of `claude agents --json --all` (id,name,state,status) with a timestamp.
OUT=${1:-/tmp/deck-hooklog/states.log}; prev=""
while :; do
  cur=$(claude agents --json --all 2>/dev/null | jq -c '[.[] | select(.id!="90a56ab6") | {id,name,kind,state,status}]')
  [ "$cur" != "$prev" ] && { printf '%s %s\n' "$(date +%s.%N)" "$cur" >> "$OUT"; prev=$cur; }
  sleep 0.5
done
