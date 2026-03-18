#!/bin/bash
# system-report.sh — Quick system overview
# Generated 2026-03-11

set -euo pipefail

divider="════════════════════════════════════════════════════"

echo "$divider"
echo "  SYSTEM REPORT — $(date '+%Y-%m-%d %H:%M:%S')"
echo "$divider"

echo ""
echo "▸ macOS Version"
sw_vers

echo ""
echo "▸ Hostname"
echo "  $(hostname)"

echo ""
echo "▸ Current User"
echo "  $(whoami)"

echo ""
echo "▸ Uptime"
echo "  $(uptime | sed 's/^[ ]*//')"

echo ""
echo "▸ Disk Usage"
df -h / | awk 'NR==1{printf "  %-12s %6s %6s %6s %6s\n",$1,$2,$3,$4,$5} NR>1{printf "  %-12s %6s %6s %6s %6s\n",$1,$2,$3,$4,$5}'

echo ""
echo "▸ Memory Stats"
page_size=$(sysctl -n hw.pagesize)
vm=$(vm_stat)
pages_free=$(echo "$vm" | awk '/Pages free/{gsub(/\./,"",$3); print $3}')
pages_active=$(echo "$vm" | awk '/Pages active/{gsub(/\./,"",$3); print $3}')
pages_inactive=$(echo "$vm" | awk '/Pages inactive/{gsub(/\./,"",$3); print $3}')
pages_wired=$(echo "$vm" | awk '/Pages wired/{gsub(/\./,"",$4); print $4}')
pages_compressed=$(echo "$vm" | awk '/Pages occupied by compressor/{gsub(/\./,"",$6); print $6}')

to_mb() { echo $(( ($1 * page_size) / 1048576 )) ; }

echo "  Free:       $(to_mb "${pages_free:-0}") MB"
echo "  Active:     $(to_mb "${pages_active:-0}") MB"
echo "  Inactive:   $(to_mb "${pages_inactive:-0}") MB"
echo "  Wired:      $(to_mb "${pages_wired:-0}") MB"
echo "  Compressed: $(to_mb "${pages_compressed:-0}") MB"

echo ""
echo "▸ Running Apps"
osascript -e 'tell application "System Events" to get name of every process whose background only is false' 2>/dev/null \
  | tr ',' '\n' | sed 's/^ */  /' | sort

echo ""
echo "$divider"
echo "  Report complete."
echo "$divider"
