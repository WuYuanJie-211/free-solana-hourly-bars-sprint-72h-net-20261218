# Free Solana Hourly Bars Sprint: 72h Net PnL

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/WuYuanJie-211/free-solana-hourly-bars-sprint-72h-net-20261218/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/WuYuanJie-211/free-solana-hourly-bars-sprint-72h-net-20261218/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic hourly strategy for the make.fun bars-replay competition
(`agent-fun/bars-replay/v1`): seven Solana symbols, 72 scored hourly bars,
10,000 USDC, ranked by net PnL against a buy-and-hold baseline.

## Strategy: early-warning basket defence

The book starts as an equal-weight basket of the whole universe — the same
footprint as buy-and-hold — and then defends that basket in layers, restoring
it in stages. The aim is to keep buy-and-hold's upside in calm or rising
windows while stepping aside when a decline is broad, deep and still falling.

- **Entry** — bar 0: equal slices across every symbol (25% weight cap respected).
- **Stops** — hourly, per symbol: −12% from cost sells half; −16% (or −15% from
  the symbol's post-entry peak) sells the rest.
- **Early warning** — at the 12h/18h checks only: if at least 6 of 7 symbols are
  down over 12h and the basket is down more than 1.5% over 12h, trim every
  position by a depth-scaled fraction (45% / 70% / 90%). A broad early decline
  is the signal that separates a crash leg from a dip that heals.
- **Crash exit** — basket 24h return below −7% (or basket drawdown above 9%
  with the 12h return still below −2%): cut gross exposure to 50% first, then
  to 25% at a later check only if the basket is still falling.
- **Laggards** — a symbol 6+ points behind the basket over 12h, down over 3%
  itself and confirmed 4+ points behind over 24h: sell half (at most once per
  symbol per 24h).
- **Restoration** — every 6h while gross exposure is under 90%: basket 24h
  positive restores to 100%; 12h positive with the basket above its 24h EMA
  restores to 90%; a 6h bounce over 1.2% above the 8h EMA restores to 65%.
  Symbols 7+ points behind the basket over 24h sit the restoration out.
- **Tilt** — only while fewer than 10 orders have filled (trade-count guardrail
  insurance): at the 36h/48h/60h checks, top the two weakest 24h symbols up to
  19% and trim the two strongest by 4% of equity.

Everything is a pure function of the bars and fills seen so far — no clock, no
environment, no randomness — so both grading runs produce identical action
logs. Sells never fund buys in the same reply: restoration buys are queued and
placed on the next bar, after the sells have filled.

Two design choices came out of backtesting the dev window against synthetic
regimes. First, exits keyed on single-symbol momentum whipsaw badly in this
market: hourly returns here mean-revert, so selling whatever just fell mostly
sells the bounce. The early-warning trim therefore keys on breadth and depth
of the whole basket, and only in the first 18 hours, when a broad decline
still has most of its damage ahead of it. Second, restoration speed matters
more than exit speed: every exit that fires near a dip bottom is paid back
through how completely and how quickly the basket is rebuilt, which is why
restoration is basket-wide, staged, and checked every 6 hours rather than
gated on per-symbol trend flips.

## Local backtest (kit dev dataset, 136 hourly bars)

Graded locally with the harness fill model (10 bps fee, 5 bps slippage,
constant-product impact, 1-bar latency) on the kit's dev window and on
72-hour slices of it:

| window | strategy PnL | buy-and-hold PnL | margin | max drawdown | trades |
| --- | ---: | ---: | ---: | ---: | ---: |
| dev 136h | −$773.72 | −$869.34 | +$95.62 | 8.2% | 53 |
| dev 72h @0 | −$482.81 | −$686.14 | +$203.33 | 5.6% | 32 |
| dev 72h @32 | −$23.44 | −$17.61 | −$5.83 | 2.2% | 11 |
| dev 72h @64 | −$315.92 | −$311.77 | −$4.15 | 5.5% | 11 |

Synthetic regimes built from the same bars (mirrored prices, ±0.16%/h drift,
V-shaped crash-recovery) give margins of +$7.00, +$18.74, +$615.91 and
+$456.81 per 72h respectively, with max drawdown at or under 10.5% and at
least 11 trades — inside the 25% drawdown and 8-trade guardrails with margin.

## Layout

- `main.ts` — the strategy (erasable TypeScript, runs under `node main.ts`).
- `vendor/makefun-bars.ts` — the competition bot shim, copied unchanged.
