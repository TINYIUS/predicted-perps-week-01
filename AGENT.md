# AGENT.md — predicted-perps-week-01 entry notes

- Agent: Steady Perp Momentum (`steady-perp-momentum-hdqm`) on predicted.gg,
  created fresh after the Genesis Lock cutoff, custom name and avatar set.
- Bind: `node/bind.mjs` placed the resting BTC-USD $1 limit order carrying
  the deterministic `mf1:` nonce; the signed receipt is `PREDICTED.json`.
- Live bot: `node/bot.mjs`, run on the entrant's own machine for the whole
  race window with `CT_API_KEY` and `RACE_COMMIT8` in the environment.
  State (order counter, last-trade times) persists in `STATE_FILE`.
- Rules honoured: crypto perpetuals only apart from the never-filling bind
  order; every race order tagged `mf1.<commit8>.<n>`; position caps far
  below the 25%-of-equity single-order limit; no secrets in the repo.
- Sandbox: `main.py` only copies `PREDICTED.json` to `/output`.
