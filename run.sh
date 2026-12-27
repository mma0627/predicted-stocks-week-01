#!/bin/sh
# Runner (not installed yet): cron every 5 min or systemd user timer.
# Env file (mode 600, outside repo) must set CT_API_KEY and RACE_COMMIT8; DRY_RUN=0 for live.
set -eu
cd "$(dirname "$0")"
set -a; . "${ENV_FILE:-$HOME/.config/naiwa-predicted-stocks-week-01.env}"; set +a
ONCE=1 exec node bot.mjs >> bot.log 2>&1
