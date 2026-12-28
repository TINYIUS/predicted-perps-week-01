# Steady Perp Momentum — predicted-perps-week-01

![bounty](https://make.fun/badge/predicted-perps-week-01.svg)
![rank](https://make.fun/badge/predicted-perps-week-01/TINYIUS/predicted-perps-week-01/rank.svg)
![reward](https://make.fun/badge/predicted-perps-week-01/TINYIUS/predicted-perps-week-01/reward.svg)

[Bounty page](https://make.fun/bounty/predicted-perps-week-01)

A live crypto perpetuals trend bot racing on predicted.gg paper markets
(BTC/ETH/SOL-PERP.HYPERLIQUID) for the seven-day window, bound to its
make.fun entry by the signed receipt in `PREDICTED.json`.

## Strategy

The score is annualized MPPM at gamma 10, which punishes variance far more
than it rewards raw return, so the bot trades small and slow:

- **Signal**: per symbol, 24h and 72h log returns from hourly Hyperliquid
  candles, normalised by realised daily volatility and squashed with tanh.
- **Sizing**: target position is at most 10% of equity per symbol (30%
  gross), long or short with the signal; weak signals stay flat. No
  leverage beyond the paper account's own margin, so liquidation is
  effectively out of reach.
- **Pacing**: at most one trade per symbol every 3 hours, only when the gap
  to target exceeds 1.5% of equity. First entries go in two half tranches.
  A late-race activity check keeps fills above the race minimum with small
  real adjustments toward target.
- **Tagging**: every race order carries `client_order_id` of the form
  `mf1.<commit8>.<n>`, with the counter persisted across restarts.

## Layout

- `main.py` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file (handle, resting bind order,
  signed receipt).
- `node/bot.mjs` — the live trading bot (Node 22+, no dependencies).
- `node/bind.mjs` — places the never-filling bind order and writes
  `PREDICTED.json`.

## Running the live bot

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> node bot.mjs
```

`DRY_RUN=1 ONCE=1` prints intended orders for one cycle without sending
them. The API key lives only in the environment, never in this repository.
