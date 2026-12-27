# quiet-tide-equities

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/2425915894lxy-jpg/quiet-tide-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/2425915894lxy-jpg/quiet-tide-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Low-variance US equities paper-trading bot racing live on predicted.gg for
make.fun's "Race a live US equities bot on predicted.gg for a week" bounty.
The agent is **Quiet Tide Equities** (`quiet-tide-equities-t9ry`), bound to
this entry by the signed receipt in `PREDICTED.json`.

## Strategy

Scoring is annualized MPPM at gamma = 10 over five NYSE trading-day splits,
where the variance penalty is roughly `(gamma/2) * sigma^2`: steady small
gains beat coin-flip large ones. The bot therefore:

- keeps most equity in cash (gross exposure capped at 45%, single name at
  10%, gold + long Treasuries combined at 12%),
- only goes long liquid ETFs (SPY, QQQ, IWM, DIA, XLK, XLF, GLD, TLT)
  whose 20-day trend and 5-day momentum are positive when scaled by
  recent volatility, and skips names stretched more than 2.5 sigma above
  their 5-day average (mean-reversion guard against chasing spikes),
- sizes each name inversely to its volatility (equal risk contribution),
- exits a name down 1.8% from average cost, flattens everything and stops
  for the day at -0.6% portfolio P&L, halves targets after +0.6%,
- is flat before every close, so overnight gaps never enter a daily split.

Everything is deterministic: no randomness, sorted symbol processing, and a
persisted monotonic order counter tagging every race order
`mf1.<commit8>.<n>`.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the agent.
- `bot/strategy.mjs` — pure signal/sizing/MPPM math (no I/O).
- `bot/bot.mjs` — live bot: account/positions/orders via
  `https://api.predicted.gg`, signals from an external public price feed
  (predicted.gg serves no quotes by design).
- `bot/bind.mjs` — places the far-below-touch resting bind order and
  writes `PREDICTED.json`.
- `test/` — `node --test` unit tests for the strategy math and nonce.

## Run it

```sh
node --test "test/*.test.mjs"          # local tests, no network, no keys
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of the submitted commit> \
  node bot/bot.mjs                     # live paper trading, own machine
```

`DRY_RUN=1 ONCE=1` logs intended orders without sending any. API keys are
read from the environment only and are never committed.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
