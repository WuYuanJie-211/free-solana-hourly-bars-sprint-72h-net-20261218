// Free Solana Hourly Bars Sprint: 72h Net PnL (agent-fun/bars-replay/v1).
//
// Strategy "early-warning basket defence": start fully invested in an equal-weight basket of the
// whole universe (the same footprint as buy-and-hold), then defend it in layers and restore it in
// stages, so the book keeps buy-and-hold's upside in calm or rising windows while stepping aside
// when a decline is broad, deep and still falling.
//
//   entry      bar 0: equal slices across every symbol (25% weight cap respected).
//   stops      hourly, per symbol: -12% from cost sells half, -16% (or -15% from the symbol's
//              post-entry peak) sells the rest.
//   warn       at the 12h/18h checks only: if >= 6 of 7 symbols are down over 12h and the basket
//              is down > 1.5% over 12h, trim every position by a depth-scaled fraction (45% for
//              a shallow warning, 70% past -2.5%, 90% past -4%). A broad early decline is the
//              one signal that separates a crash leg from a dip that heals.
//   crash      basket 24h return < -7% (or basket drawdown > 9% with 12h still < -2%): cut gross
//              exposure to 50% first, and to 25% at a later check only if the basket is still
//              falling (12h < -2% and 6h < 0). Staging keeps a V-bottom from being sold twice.
//   laggards   a symbol 6+ points behind the basket over 12h, down > 3% itself and confirmed
//              4+ points behind over 24h: sell half (at most once per symbol per 24h).
//   restore    every 6h while gross < 90%: basket 24h > 0 restores to 100%; 12h > 0 and basket
//              above its 24h EMA restores to 90%; a 6h bounce > 1.2% above the 8h EMA restores
//              to 65%. Symbols 7+ points behind the basket over 24h sit the restoration out.
//   tilt       only while fewer than 10 orders have filled (trade-count guardrail insurance):
//              at the 36h/48h/60h checks, top the two weakest 24h symbols up to 19% and trim
//              the two strongest by 4% of equity.
//
// Deterministic: no clock, no environment, no randomness; every decision is a pure function of
// the bars and fills seen so far. Sells decided on a bar never fund buys in the same reply:
// restoration buys are queued and placed on the next bar, after the sells have filled.

import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const STOP_HALF = 0.12;
const STOP_FULL = 0.16;
const TRAIL = 0.15;
const LAG_GAP12 = 0.06;
const LAG_GAP24 = 0.04;
const CRASH_M24 = -0.07;
const CRASH_GROSS = 0.25;
const WARN_M12 = -0.015;
const BREADTH_MIN = 6;
const ORDER_BPS = 500;
const ENTRY_BPS = 10000;

function mom(xs: number[], k: number): number | null {
  if (xs.length <= k) return null;
  return xs[xs.length - 1] / xs[xs.length - 1 - k] - 1;
}

function ema(xs: number[], span: number): number | null {
  if (xs.length === 0) return null;
  if (xs.length <= span) return xs.reduce((a, b) => a + b, 0) / xs.length;
  let v = 0;
  for (let j = 0; j < span; j++) v += xs[j];
  v /= span;
  const a = 2 / (span + 1);
  for (let j = span; j < xs.length; j++) v += a * (xs[j] - v);
  return v;
}

interface BuyPlan { symbol: string; target: number }

const hist = new Map<string, number[]>();
const latest = new Map<string, number>();
const base = new Map<string, number>();
const idxHist: number[] = [];
const peak = new Map<string, number>();
const stopped = new Set<string>();
const lagTrimAt = new Map<string, number>();
let started = false;
let warned = 0;
let crashStage = 0;
let pendingBuys: BuyPlan[] | null = null;
let filledTrades = 0;

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const info = state.hello.symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      const close = Number(bar.c) / 10 ** info.price_scale;
      if (!hist.has(bar.symbol)) hist.set(bar.symbol, []);
      hist.get(bar.symbol)!.push(close);
      latest.set(bar.symbol, close);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;

    const i = state.seq - state.warmupBars;
    if (state.warmingUp || i < 0) return [];

    if (i === 0) for (const s of symbols) if (latest.has(s)) base.set(s, latest.get(s)!);
    let idxSum = 0;
    let idxCount = 0;
    for (const s of symbols) {
      if (base.has(s) && latest.has(s)) { idxSum += latest.get(s)! / base.get(s)!; idxCount++; }
    }
    if (idxCount > 0) idxHist.push(idxSum / idxCount);

    const eq = Number(state.equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const soldNow = new Set<string>();

    for (const [sym] of state.positions) {
      const c = latest.get(sym);
      if (c !== undefined) peak.set(sym, Math.max(peak.get(sym) ?? c, c));
    }

    const buyOrders = (buys: BuyPlan[]): OrderInput[] => {
      const out: OrderInput[] = [];
      let cashLeft = state.cash;
      for (const b of buys) {
        const pos = state.positions.get(b.symbol);
        const cur = pos ? Number(state.value(b.symbol, pos.qty)) : 0;
        let amt = BigInt(Math.floor(eq * b.target) - cur);
        if (amt > cashLeft) amt = cashLeft;
        if (amt < minNotional) continue;
        out.push({ side: 'buy', symbol: b.symbol, notional_quote_units: amt, max_slippage_bps: ORDER_BPS });
        cashLeft -= amt;
        stopped.delete(b.symbol);
        if (!peak.has(b.symbol) && latest.has(b.symbol)) peak.set(b.symbol, latest.get(b.symbol)!);
      }
      return out;
    };

    if (!started) {
      started = true;
      const n = BigInt(symbols.length);
      let slice = state.cash / n;
      const cap = (state.equity * 2500n) / 10000n;
      if (slice > cap) slice = cap;
      for (const s of symbols) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: slice, max_slippage_bps: ENTRY_BPS });
        if (latest.has(s)) peak.set(s, latest.get(s)!);
      }
      return orders;
    }

    // Hourly per-symbol stops.
    for (const [sym, pos] of state.positions) {
      const c = latest.get(sym);
      if (c === undefined || pos.cost <= 0n) continue;
      const val = Number(state.value(sym, pos.qty));
      const loss = 1 - val / Number(pos.cost);
      const pk = peak.get(sym) ?? c;
      const trailDd = pk > 0 ? 1 - c / pk : 0;
      if (loss > STOP_FULL || trailDd > TRAIL) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: ORDER_BPS });
        soldNow.add(sym);
        peak.delete(sym);
        stopped.add(sym);
      } else if (loss > STOP_HALF && !stopped.has(sym)) {
        const tq = pos.qty / 2n;
        if (tq > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty: tq, max_slippage_bps: ORDER_BPS });
          stopped.add(sym);
        }
      }
    }

    if (pendingBuys !== null) {
      const buys = pendingBuys;
      pendingBuys = null;
      return orders.concat(buyOrders(buys));
    }

    if (i >= 6 && i % 6 === 0) {
      const im6 = mom(idxHist, 6);
      const im12 = mom(idxHist, 12);
      const im24 = mom(idxHist, 24);
      const ema24 = ema(idxHist, 24);
      const ema8 = ema(idxHist, 8);
      const I = idxHist[idxHist.length - 1];
      let idxPeak = 0;
      for (const x of idxHist) if (x > idxPeak) idxPeak = x;
      const basketDd = idxPeak > 0 ? (idxPeak - I) / idxPeak : 0;
      let grossValue = 0;
      for (const [sym, pos] of state.positions) grossValue += Number(state.value(sym, pos.qty));
      const curGross = eq > 0 ? grossValue / eq : 0;
      const m12s = new Map<string, number | null>();
      let breadth = 0;
      for (const s of symbols) {
        const m = mom(hist.get(s) ?? [], 12);
        m12s.set(s, m);
        if ((m ?? 0) < 0) breadth++;
      }

      const sells: OrderInput[] = [];
      let buys: BuyPlan[] = [];
      const sellFrac = (frac: number) => {
        const num = BigInt(Math.round(frac * 10000));
        for (const [sym, pos] of state.positions) {
          if (soldNow.has(sym)) continue;
          const tq = (pos.qty * num) / 10000n;
          if (tq > 0n) sells.push({ side: 'sell', symbol: sym, qty: tq, max_slippage_bps: ORDER_BPS });
        }
      };

      const crash = (im24 !== null && im24 < CRASH_M24) || (basketDd > 0.09 && (im12 ?? 0) < -0.02);
      let crashTarget: number | null = null;
      if (crash && crashStage === 0) { crashTarget = 0.5; crashStage = 1; }
      else if (crashStage === 1 && im12 !== null && im12 < -0.02 && (im6 ?? 0) < 0) {
        crashTarget = CRASH_GROSS; crashStage = 2;
      }
      if (crashTarget !== null && curGross > crashTarget + 0.05) {
        sellFrac(1 - crashTarget / curGross);
        warned = 2;
      } else if (i <= 18 && im12 !== null && breadth >= BREADTH_MIN && im12 < WARN_M12 && warned === 0) {
        sellFrac(im12 < -0.04 ? 0.9 : im12 < -0.025 ? 0.7 : 0.45);
        warned = 1;
      }

      if (im12 !== null) {
        for (const [sym, pos] of state.positions) {
          if (soldNow.has(sym)) continue;
          if (i - (lagTrimAt.get(sym) ?? -999) < 24) continue;
          const m12 = m12s.get(sym) ?? null;
          const sm24 = mom(hist.get(sym) ?? [], 24);
          if (m12 !== null && m12 < im12 - LAG_GAP12 && m12 < -0.03 &&
              (sm24 === null || im24 === null || sm24 < im24 - LAG_GAP24)) {
            const tq = pos.qty / 2n;
            if (tq > 0n) {
              sells.push({ side: 'sell', symbol: sym, qty: tq, max_slippage_bps: ORDER_BPS });
              lagTrimAt.set(sym, i);
            }
          }
        }
      }

      if (sells.length === 0 && curGross < 0.9) {
        let G: number | null = null;
        if (im24 !== null && im24 > 0) G = 1.0;
        else if (im12 !== null && im12 > 0 && ema24 !== null && I > ema24) G = 0.9;
        else if (im6 !== null && im6 > 0.012 && ema8 !== null && I > ema8) G = 0.65;
        if (G !== null && G > curGross + 0.05) {
          const incl: string[] = [];
          for (const s of symbols) {
            const sm24 = mom(hist.get(s) ?? [], 24);
            if (im24 !== null && sm24 !== null && sm24 < im24 - 0.07) continue;
            incl.push(s);
          }
          const t = Math.min(0.24, G / incl.length);
          buys = incl.map((s) => ({ symbol: s, target: t }));
          if (G >= 0.85) { warned = 0; crashStage = 0; }
        }
      }

      if ((i === 36 || i === 48 || i === 60) && sells.length === 0 && buys.length === 0 && filledTrades < 10) {
        const rel = [...symbols].sort((a, b) => {
          const ma = mom(hist.get(a) ?? [], 24) ?? 0;
          const mb = mom(hist.get(b) ?? [], 24) ?? 0;
          return ma !== mb ? ma - mb : a < b ? -1 : 1;
        });
        buys = [
          { symbol: rel[0], target: 0.19 },
          { symbol: rel[1], target: 0.19 },
        ];
        for (const s of [rel[rel.length - 1], rel[rel.length - 2]]) {
          const pos = state.positions.get(s);
          if (!pos) continue;
          const val = state.value(s, pos.qty);
          if (val <= 0n) continue;
          const target = (state.equity * 4n) / 100n;
          let tq = (pos.qty * target) / val;
          if (tq > pos.qty) tq = pos.qty;
          if (tq > 0n) sells.push({ side: 'sell', symbol: s, qty: tq, max_slippage_bps: ORDER_BPS });
        }
      }

      orders.push(...sells);
      if (sells.length > 0 || soldNow.size > 0) {
        pendingBuys = buys;
        return orders;
      }
      return orders.concat(buyOrders(buys));
    }

    return orders;
  },
});
