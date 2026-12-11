# mf-pumpfun-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/jolly-kestrel-76/mf-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/jolly-kestrel-76/mf-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A selective, small-size paper-trading bot for the pump.fun bonding-curve replay
(`pumpfun-replay/v2`, 10 SOL capital, ranked by net PnL on a future 6-hour window).

Fees decide everything here — roughly 1.25% per side in curve fees plus
0.000105 SOL of transaction fees per order, with buys capped at 1% of a
curve's real SOL reserve — so the bot trades rarely and small instead of
churning. It only buys mature, liquid curves (6–65 SOL of real reserve) that
show sustained, broad-based buy pressure over the last ~120 slots: net inflow,
several distinct buyers, no single wallet dominating, price rising but not
already vertical, and the creator not having sold. One entry per coin, sized
at up to 0.2 SOL (and always within the reserve cap), with tight buy slippage
so a price that jumps during the 2-slot latency is refused rather than chased.

Exits are mechanical: take-profit, a trailing stop once a position is
meaningfully up, a tight stop-loss, a time stop (momentum on these curves
decays in minutes), an immediate exit if the creator sells, and a wind-down
near the end of the assumed 6-hour window. At most four selective positions
are held at once, keeping one slot spare.

The qualification guardrail (a ≥0.01 SOL round trip on at least 20 distinct
coins, max drawdown ≤50%) is handled explicitly: selective trades count
toward it, and if the counted pace lags the window the bot tops up with
minimal 0.015 SOL probe round trips on liquid curves — buy, then sell as soon
as the position lands — paced from the start of the window so qualification
is banked early rather than chased late.

The bot is deterministic: no clock, no environment, no randomness. Elapsed
time comes from event timestamps in the batch stream. See `STRATEGY.md` for
the design notes, the variants tried, and local grading results.

## Run it

The grader runs the bot as `node main.ts` (Node 22+, type stripping, no build
step, no dependencies — the protocol shim is vendored in `vendor/`). It speaks
the `agent-fun/replay/v2` line protocol on stdin/stdout. To grade it locally
with a make.fun kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=yf81s39k&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
