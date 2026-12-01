# btc-race-24h-20261201-1800-ka

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/hiduplahzomb/btc-race-24h-20261201-1800-ka/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/hiduplahzomb/btc-race-24h-20261201-1800-ka/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Mean-reversion bounce bot for CBBTC/USDC on 1-minute bars
(`agent-fun/bars-replay/v1`, Node 22, stdlib + vendored SDK shim only).

## How it works

Starts 100% in cash. It buys sharp dips against the recent high and lets each
lot ride the bounce to a patient target — no static core, every lot is bought
on a dip signal and sold on target, stop, or wind-down.

- **Reference:** highest close of the last 120 bars (rolling max).
- **Dip ladder:** one $200 slice when the close is 30 / 60 / 90 bps below that
  max (one slice per level per episode; the episode resets when price recovers
  to within 10 bps of the max). Max position $800.
- **Bounce confirmation:** only buys on a bar that closed up vs the prior bar,
  so it does not catch a knife mid-fall.
- **Trend filter:** no buys when the 120-bar return is below −60 bps, or the
  12-bar EMA sits more than 60 bps under the 60-bar EMA.
- **Exits:** per lot, sell at +175 bps above its fill price (target is ~10x the
  ~15 bps round-trip cost of a $200 slice). Whole-position stop at −150 bps
  under the average fill price.
- **Wind-down:** no new buys from bar 1240; everything flattened from bar
  1290 (window = 1440 one-minute bars).

Deterministic: no clock, no environment, no randomness. Time is bar time only.

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim.

## Grade locally

From the kit directory:

```
node cli/makefun.mjs grade-local --kit <kitdir> --bot <this repo> --driver process
```
