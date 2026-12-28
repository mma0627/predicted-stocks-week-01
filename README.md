# Naiwa bot — predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/mma0627/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/mma0627/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Conservative paper-trading bot for the make.fun / predicted.gg race `predicted-stocks-week-01`,
scored by annualized MPPM(gamma=10). Long/flat only, no shorting, no leverage.

## Strategy
- Cross-sectional momentum rotation: SPY/QQQ/AAPL/NVDA ranked by blended
  1-day/3-day return, only the two strongest held at equal weight inside a
  28% total cap; a name is sold the moment it drops out of the top two.
- Entries split into three tranches twenty minutes apart.
- Kill switches anchored to UTC days (the scoring splits): halve exposure at
  -0.5% day PnL, flat at -0.8%, halt at -2% from peak; per-symbol -3% hard stop.
- Every race order is tagged `client_order_id = mf1.<commit8>.<n>` with a
  persistent counter in `.state.json` (gitignored).

## Run
Dry-run is the default and places no orders:

    CT_API_KEY=... ONCE=1 node bot.mjs

Live (only after the entry commit exists, so tagging matches):

    CT_API_KEY=... RACE_COMMIT8=<8 hex of submitted commit> DRY_RUN=0 node bot.mjs

Keys come only from the environment; never commit them. `run.sh` is a cron /
systemd-timer friendly one-shot runner reading an env file outside the repo.

## Bind
`node bind.mjs` places the far-below-touch resting bind order and writes
`PREDICTED.json` (env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
PREDICTED_AGENT_HANDLE, COMPETITION_SLUG). `main.ts` is the sandbox
entrypoint that copies `PREDICTED.json` to `/output/PREDICTED.json`.

Paper trading only; no real money moves.
