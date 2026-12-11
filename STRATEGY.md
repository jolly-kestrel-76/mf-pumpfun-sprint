# Strategy notes — mf-pumpfun-sprint

Competition: Pump.fun 6h Paper Sprint (`pumpfun-replay/v2`), 10 SOL capital,
max 5 open positions, buys capped at 1% of a curve's real SOL reserve,
max 16 orders/batch, 2-slot latency. Fees ≈1.25%/side (95bps protocol +
30bps creator fallback) + 0.000105 SOL tx fees per order, 2% failed txs.
Guardrails: ≥0.01 SOL round trip on ≥20 distinct coins, max drawdown ≤50%.
Prize only if net PnL > 0. Final window is a future unseen 6h; the dev kit
window is ~24h, so the bot paces itself for 6h (probe pacing, entry cutoff
20 min before the assumed end, late wind-down) and effectively only trades
the first ~6h of the dev window. All scores below are `grade-local
--driver process` on the dev kit unless stated.

## Reference scores (kit baselines / pilots, as shipped)

| bot | net PnL (SOL) | fills | mints | max DD | compliant |
|---|---|---|---|---|---|
| baseline-hold-cash | 0.000000 | 0 | 0 | 0.0% | no (0 mints) |
| baseline-equal-weight | -0.019283 | 5 | 5 | 0.93% | no |
| pilot momentum | -9.614661 | 410 | 46 | 96.8% | no |
| pilot reversion | -3.902887 | 2346 | 198 | 48.4% | yes |
| pilot sniper | -0.480982 | 843 | 352 | 5.3% | yes |

Every shipped pilot loses heavily on this dev window, mostly through size
and churn: fees alone were 1.06 SOL (momentum), 1.96 SOL (reversion) and
0.33 SOL (sniper). That set the design direction: trade rarely, trade small,
cut losers fast, and treat the qualification guardrail as an explicit,
budgeted cost rather than a by-product of churn.

## Shipped design

- **Entry (mature-curve momentum):** real reserve 6–65 SOL, age ≥150 slots
  (unknown-age curves allowed if liquid), creator has not sold. Over the
  last 120 slots: net buy flow ≥1.2 SOL, ≥5 buys from ≥4 distinct buyers,
  largest buyer ≤55% of buy flow, last trade a buy, price up 3–60% over the
  window and within 10% of the window high (rising, not vertical, not
  already fading). One selective entry per coin, ever.
- **Sizing:** target 0.2 SOL, never above 95% of the 1%-of-reserve cap,
  minimum 0.02 SOL (below that fixed tx fees dominate). At most 4 selective
  positions concurrent (one slot kept spare). Buy slippage 600bps so a price
  that jumps during latency is refused instead of chased.
- **Exits (whole position, sell slippage wide open):** take-profit +25%,
  stop-loss −10% on liquidation value vs cost, trailing stop (arm +14%,
  trail 12%), creator-sell exit, time stop at 500 slots unless up ≥10%
  (hard cap 1000 slots), wind-down near the assumed window end.
  Liquidation value is estimated from virtual reserves with the constant-
  product sell formula, capped by real reserves, less ~1.25% sell fees.
- **Qualification probes:** counted distinct ≥0.01 SOL round-trip mints are
  tracked from fills. If the counted pace lags a schedule that banks 22
  mints by ~4.5h (faster in the last 30 min), the bot buys 0.015 SOL of a
  calm, liquid curve (real reserve ≥8 SOL, recently active, small recent
  price/flow move — probes bought into a vertical move give it back) and
  sells as soon as the position lands. Selective trades count toward the
  guardrail, so probes only top up the shortfall; in a quiet window they
  alone guarantee ≥20 distinct round trips.
- **Safety/determinism:** no clock/env/random; elapsed time from event
  timestamps; empty batches, unknown mints and zero reserves are handled
  (price/liquidation guards return 0); pending buys/sells are never
  duplicated; order count is capped at the batch limit; cash checks include
  pending orders and tx fees.

## Variants tried (dev net PnL, SOL)

Round 1 — three distinct entry families, small size:

| variant | PnL | fills | mints | DD | verdict |
|---|---|---|---|---|---|
| momentum 0.10, TP35/SL18, hold 1200 | -0.053478 | 76 | 35 | 1.56% | discarded (slow exits) |
| momentum 0.05, TP25/SL14, hold 800 | +0.008848 | 76 | 35 | 0.26% | kept as base |
| reversion dip-buy 0.08, TP20/SL12 | -0.013585 | 54 | 26 | 0.27% | discarded (only 3 selective trades; probes dominated) |
| sniper 0.05, TP40/SL20, hold 350 | -0.188013 | 136 | 66 | 2.08% | discarded (launch flow is a fee trap) |

Round 2 — around the momentum base: slower exits (TP35/SL18/hold1200)
-0.025908 discarded; stricter flow (net ≥2.0, ≥6 buyers) +0.000729
discarded; looser flow (net ≥0.8, real ≥5) -0.003232 discarded; size 0.07
+0.020241 kept.

Round 3 — size/exits: size 0.09 +0.030857; TP20 -0.004504 discarded;
SL10 +0.031404 kept; hold 500 +0.030884 kept.

Round 4 — combinations: 0.07/SL10/hold500 +0.039114; 0.09/SL10/hold500
+0.054792; probe target 22 (from 26) +0.041096 at 0.07; 60-slot flow
window +0.006607 discarded.

Round 5 — size scaling (SL10/hold500): 0.12 → +0.076052; 0.20 → +0.129784;
0.35 → +0.126236 (reserve cap binds; no further gain, more tail risk —
discarded). Drawdown stayed ≤0.51% even at 0.20, since exposure is at most
~0.8 SOL of the 10 SOL bankroll.

Final adjustments (principled, not dev-fitted): probe target 26 → 22 with
no pace slack (selective trades usually cover most of the guardrail; probe
bleed measured at ≈−0.0013 SOL per probe, −0.024 SOL total at target 26),
and calm-curve probe selection. This changed which selective entries got a
position slot and lowered the dev score to +0.054604 — accepted, because
the stress spread (below) was essentially unchanged and the quiet-window
qualification cost is lower.

## Final dev score and stress

- Dev: **+0.054604461 SOL** (54,604,461 lamports), 60 fills, 29 distinct
  mints, 29 counted round-trip mints (≥20 ✓), max drawdown 0.72% (≤50% ✓),
  compliant, 1 rejected, 3 failed txs. Top 3 coins contributed 72.5% of
  gains; net without them is −0.103 SOL — the dev score leans on a few
  coins, as pump.fun PnL usually does.
- Stress (`--stress 10`, rebuilt copies of the dev window): median
  **−0.059990 SOL**, p10 −0.176124, p90 −0.026726, 10/10 copies below zero.
  The 0.20-size variant before the final probe adjustments had a near-
  identical stress median (−0.060688, also 10/10 below zero) despite its
  higher dev score, which is why the dev-score difference was not chased.
  Honest read: after ~2.5% round-trip fees the signal is roughly break-even
  to slightly negative in a typical window; the position sizing keeps a bad
  window to a few hundredths of a SOL while retaining enough variance for a
  positive finish when a runner is caught early. That trade-off fits a
  prize that only pays on net PnL > 0.
- Determinism: the final commit was graded twice with identical scores
  (grade-local also runs the bot twice internally and requires byte-
  identical action logs).
