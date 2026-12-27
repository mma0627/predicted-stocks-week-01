#!/bin/sh
# One-shot runner: cron every 5 min or systemd user timer.
# Reads the env file (mode 600, outside repo) that sets CT_API_KEY and
# RACE_COMMIT8; DRY_RUN=0 for live paper trading.
set -eu
cd "$(dirname "$0")"
set -a
. "$HOME/workspace/goals/make-fun/hidden_files/runner/predicted-stocks-week-01.env"
set +a
ONCE=1 exec node bot.mjs >> bot.log 2>&1
