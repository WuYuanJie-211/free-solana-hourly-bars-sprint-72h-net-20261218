# Free Solana Hourly Bars Sprint: 72h Net PnL

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/WuYuanJie-211/free-solana-hourly-bars-sprint-72h-net-20261218/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/WuYuanJie-211/free-solana-hourly-bars-sprint-72h-net-20261218/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic hourly strategy for the make.fun bars-replay competition
(`agent-fun/bars-replay/v1`): seven Solana symbols, 72 scored hourly bars,
10,000 USDC, long-only, ranked by net PnL against a buy-and-hold baseline.

## Strategy: contrarian basket ladder + residual reversion

The previous basket-defence entry lost 7.7% on the dev window with a 0% win
rate: it held a near-full equal-weight basket through a window where
buy-and-hold lost 8.6% and every symbol fell, so every defensive sale closed
below cost. Fees were only $46 of the $774 loss — the failure was beta, not
an inverted signal. Measurement on the dev window (136 hourly bars) showed
where the edge actually is: 1–3h residual reversion is ~0 (correlation
−0.02..+0.04, ~+3bps forward) against a ~46bps round-trip cost, while
12–24h residual reversion is real (correlation −0.25..−0.33, bottom-quartile
forward residual +0.3%..+0.6%), and the basket's own 12h return
mean-reverts. The redesign trades at that half-day horizon:

- **Beta sleeve** — an equal-weight basket whose target gross follows a
  contrarian ladder on the basket's 12h log return, re-evaluated every
  3 bars: below −2% → 75%, below −0.8% → 55%, below +0.8% → 20%, below
  +2% → 15%, else 5%. In a crash (basket 12h < −3.5% or 24h < −6%) the
  ladder scales by 0.4 and residual entries pause.
- **Residual sleeve** — per-symbol 18h residual (symbol log return minus
  basket log return), z-scored by trailing 72h residual volatility. Buy at
  z ≤ −1.0 with a negative own 18h return when the expected reversion (half
  the residual) clears 2.5× the round-trip cost (fee + slippage + live pool
  impact). Volatility-scaled size, capped at 22% of equity; at most 3
  concurrent positions; 8-bar cooldown per symbol.
- **Exits** — residual recovered to half its entry value, +2% take-profit,
  −1.8% hard stop, or a 20-bar time stop.
- **Execution** — orders fill at the next bar's open; sells never fund
  same-reply buys, so buys wait a bar when sells are queued. Slippage caps
  (150bps entries, 80bps reversion exits, 400bps stops) mainly bound our
  own pool impact.

Everything is a pure function of the bars and fills seen so far — no clock,
no environment, no randomness — so both grading runs produce identical
action logs.

## Local backtest (kit dev dataset, 136 hourly bars, official local grader)

| entry | net PnL | win rate | max drawdown | exposure | trades | PnL at 2× fees |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| buy-and-hold | −$869.34 | — | — | 100% | 7 | — |
| previous basket defence | −$773.72 | 0% | 8.2% | 75.6% | 53 | −$818.60 |
| this strategy | **+$42.23** | 57% | 3.5% | 43.0% | 67 | −$13.65 |

Robustness checks in a local replica of the harness fill model: the margin
over buy-and-hold stays positive on all three 72h dev slices, under
leave-one-symbol-out (7/7), at 1.5× and 2× fees, and under ±20%
perturbations of every parameter; absolute PnL on this down-trending dev
window stays within ±$100 of zero, i.e. the edge is relative (beating
buy-and-hold), not an absolute-return claim. Synthetic mirrored and
drift-trend windows were also tested; the strategy's known weak regime is
a strong uninterrupted uptrend, where the contrarian ladder holds less
beta than buy-and-hold.

## Layout

- `main.ts` — the strategy (erasable TypeScript, runs under `node main.ts`).
- `vendor/makefun-bars.ts` — the competition bot shim, copied unchanged.
