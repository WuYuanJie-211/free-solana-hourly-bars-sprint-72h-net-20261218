// Free Solana Hourly Bars Sprint: 72h Net PnL (agent-fun/bars-replay/v1).
//
// Strategy "contrarian basket ladder + cross-sectional residual reversion".
//
// Diagnosis of the previous basket-defence entry (dev: -7.74%, 0/53 closed trades won):
// it was a near-fully-invested equal-weight basket in a dev window where buy-and-hold lost
// -8.6% and every symbol fell; every closed slice (stops, trims) sold below cost, so the
// zero win rate was beta in a down window, not an inverted signal or accounting bug.
// Local measurement on the dev window (136 hourly bars) drove the redesign:
//   - 1-3h cross-sectional residual reversion is ~0 (corr -0.02..+0.04; bottom-quartile
//     forward residual ~+3bps) against a ~46bps round-trip cost (10bps fee + 5bps slippage
//     + pool impact, each way): short-horizon scalping cannot pay its fees here.
//   - 12-24h residual reversion is real (corr -0.25..-0.33; bottom-quartile forward
//     residual +0.3%..+0.6% over 12-24h), and the basket's own 12h return mean-reverts
//     (next-bar corr -0.14). The edge lives at the half-day horizon, so holds are 6-20 bars.
//
// Design (long-only; shorts are disallowed by the harness caps):
//   beta sleeve   an equal-weight basket whose target gross follows a contrarian ladder on
//                 the basket's 12h log return (buy weakness, sell strength), re-evaluated
//                 every 3 bars: < -2% -> 75%, < -0.8% -> 55%, < +0.8% -> 20%, < +2% -> 15%,
//                 else 5%. In a crash (basket 12h < -3.5% or 24h < -6%) the ladder is
//                 scaled by 0.4 and residual entries pause: dips are bought, falling
//                 knives are not.
//   MR sleeve     per-symbol 18h residual (symbol log return minus basket log return),
//                 z-scored by trailing 72h residual volatility. Buy when z <= -1.0, the
//                 symbol's own 18h return is negative, and the expected reversion
//                 (half the residual) clears 2.5x the round-trip cost. Size is
//                 volatility-scaled (risk budget / hourly vol, capped 22% of equity);
//                 at most 3 concurrent MR positions, 8-bar per-symbol cooldown.
//   MR exits      residual recovered to half its entry value, +2% take-profit, -1.8%
//                 hard stop, or a 20-bar time stop, whichever comes first.
//   execution     orders fill at the next bar's open; sells decided on a bar never fund
//                 buys in the same reply, so buys are deferred a bar whenever sells are
//                 queued. Slippage caps: 150bps entries, 80bps reversion exits, 400bps
//                 stops (cap mainly bounds pool impact on our own size).
//
// Deterministic: no clock, no environment, no randomness; every decision is a pure
// function of the bars and fills seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const L = 18;               // residual lookback (bars)
const ZIN = 1.0;            // entry z threshold
const RECOV = 0.5;          // exit when residual >= entry residual * RECOV
const TP = 0.02;
const SL = 0.018;
const HOLD = 20;
const EDGE_MULT = 2.5;      // expected reversion must exceed this x round-trip cost
const REVERSION_FRAC = 0.5; // expected share of the residual that reverts
const RISK = 0.4;
const MAXMR = 3;
const GROSSCAP = 0.92;
const CRASH12 = -0.035;
const CRASH24 = -0.06;
const ENTRY_BPS = 150;
const REVERT_BPS = 80;
const STOP_BPS = 400;
const REBAL_BPS = 200;

const hist = new Map<string, number[]>();
const latest = new Map<string, number>();
interface MrPos { qty: bigint; entryPx: number; entryBar: number; entryResid: number; notional: number }
const mr = new Map<string, MrPos>();
const pendingMr = new Map<string, { entryBar: number; entryResid: number; notional: number }>();
const cool = new Map<string, number>();
let betaTarget = 0.35;

function logRet(xs: number[], k: number, end?: number): number | null {
  const e = end ?? xs.length - 1;
  if (e - k < 0) return null;
  return Math.log(xs[e] / xs[e - k]);
}
function pstdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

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
    const i = state.seq - state.warmupBars;
    // Record MR fills from the previous reply.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.side !== 'buy') continue;
      const p = pendingMr.get(f.symbol);
      if (!p) continue;
      pendingMr.delete(f.symbol);
      const info = state.hello.symbols.find((s) => s.symbol === f.symbol)!;
      const px = Number(f.price) / 10 ** info.price_scale;
      mr.set(f.symbol, { qty: BigInt(f.qty), entryPx: px, entryBar: p.entryBar, entryResid: p.entryResid, notional: p.notional });
    }
    if (state.warmingUp || i < 0) return [];

    const eq = Number(state.equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const feeBps = state.hello.fees.fee_bps;
    const slipBps = state.hello.fees.slippage_bps;
    const orders: OrderInput[] = [];
    const soldNow = new Set<string>();

    const basketRet = (k: number): number | null => {
      let sum = 0;
      for (const s of symbols) {
        const r = logRet(hist.get(s) ?? [], k);
        if (r === null) return null;
        sum += r;
      }
      return sum / symbols.length;
    };
    const b6 = basketRet(6);
    const b12 = basketRet(12);
    const b24 = basketRet(24);
    const crash = (b12 !== null && b12 < CRASH12) || (b24 !== null && b24 < CRASH24);

    // Contrarian beta ladder, re-evaluated every 3 bars.
    if (i % 3 === 0) {
      if (b12 === null) betaTarget = 0.35;
      else if (b12 < -0.02) betaTarget = 0.75;
      else if (b12 < -0.008) betaTarget = 0.55;
      else if (b12 < 0.008) betaTarget = 0.2;
      else if (b12 < 0.02) betaTarget = 0.15;
      else betaTarget = 0.05;
      if (crash) betaTarget *= 0.4;
    }

    // Residuals and z-scores at the effective lookback.
    const Leff = i >= 8 ? Math.min(L, i) : 0;
    const resid = new Map<string, number>();
    const z = new Map<string, number>();
    const hourlyVol = new Map<string, number>();
    if (Leff > 0) {
      const bL = basketRet(Leff)!;
      for (const s of symbols) {
        const xs = hist.get(s) ?? [];
        const r = logRet(xs, Leff)! - bL;
        resid.set(s, r);
        const rv: number[] = [];
        const own: number[] = [];
        const start = Math.max(1, xs.length - 72);
        for (let j = start; j < xs.length; j++) {
          const o = Math.log(xs[j] / xs[j - 1]);
          own.push(o);
          let bs = 0;
          for (const t of symbols) {
            const tx = hist.get(t) ?? [];
            bs += Math.log(tx[j] / tx[j - 1]);
          }
          rv.push(o - bs / symbols.length);
        }
        const vol = rv.length > 10 ? pstdev(rv) * Math.sqrt(Leff) : 0.015;
        z.set(s, vol > 0 ? r / vol : 0);
        hourlyVol.set(s, own.length > 2 ? pstdev(own) : 0.008);
      }
    }

    // MR exits.
    for (const [s, m] of [...mr]) {
      const pos = state.positions.get(s);
      if (!pos) { mr.delete(s); continue; }
      const px = latest.get(s);
      if (px === undefined) continue;
      const pnl = px / m.entryPx - 1;
      let bps: number | null = null;
      if (pnl <= -SL) bps = STOP_BPS;
      else if ((resid.get(s) ?? 0) >= m.entryResid * RECOV || pnl >= TP) bps = REVERT_BPS;
      else if (i - m.entryBar >= HOLD) bps = REBAL_BPS;
      if (bps !== null) {
        const q = m.qty < pos.qty ? m.qty : pos.qty;
        if (q > 0n) orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: bps });
        mr.delete(s);
        cool.set(s, i);
        soldNow.add(s);
      }
    }

    const heldVal = (s: string): number => {
      const pos = state.positions.get(s);
      return pos ? Number(state.value(s, pos.qty)) : 0;
    };
    let gross = 0;
    for (const s of symbols) if (!soldNow.has(s)) gross += heldVal(s);
    gross = eq > 0 ? gross / eq : 0;

    const buys: OrderInput[] = [];
    let cashLeft = state.cash;
    const queueBuy = (s: string, amtF: number): boolean => {
      let amt = BigInt(Math.floor(amtF));
      if (amt > cashLeft) amt = cashLeft;
      if (amt < minNotional) return false;
      buys.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: ENTRY_BPS });
      cashLeft -= amt;
      return true;
    };

    // Beta sleeve rebalance every 3 bars.
    if (i % 3 === 0 && orders.length === 0) {
      const per = betaTarget > 0 ? Math.min(0.24, betaTarget / symbols.length) : 0;
      for (const s of symbols) {
        if (soldNow.has(s)) continue;
        const cur = eq > 0 ? heldVal(s) / eq : 0;
        let tgt = per;
        const m = mr.get(s);
        if (m) tgt = Math.max(per, m.notional / eq);
        if (tgt - cur > 0.03) {
          queueBuy(s, eq * (tgt - cur));
        } else if (cur - tgt > 0.04 && state.positions.has(s) && !m) {
          const pos = state.positions.get(s)!;
          const tq = BigInt(Math.floor(Number(pos.qty) * ((cur - tgt) / cur)));
          if (tq > 0n) { orders.push({ side: 'sell', symbol: s, qty: tq, max_slippage_bps: REBAL_BPS }); soldNow.add(s); }
        }
      }
    }

    // MR entries every 2 bars.
    if (Leff > 0 && !crash && i % 2 === 0) {
      const cands: { s: string; z: number; size: number }[] = [];
      for (const s of symbols) {
        if (mr.has(s) || pendingMr.has(s) || soldNow.has(s)) continue;
        if (i - (cool.get(s) ?? -999) < 8) continue;
        const r = resid.get(s)!;
        const own = logRet(hist.get(s) ?? [], Leff)!;
        // Round-trip cost: fee + slippage + estimated impact, both ways.
        const impact = state.impactBps(s, BigInt(Math.floor(eq * 0.15)));
        const rtCost = (2 * (feeBps + slipBps + (impact !== null ? Number(impact) : 8))) / 10000;
        if (z.get(s)! <= -ZIN && own < 0 && REVERSION_FRAC * Math.abs(r) > EDGE_MULT * rtCost) {
          const hv = hourlyVol.get(s) || 0.008;
          const size = Math.min(0.22, (RISK * 0.1) / Math.max(hv, 0.003));
          cands.push({ s, z: z.get(s)!, size });
        }
      }
      cands.sort((a, b) => a.z - b.z);
      for (const cd of cands) {
        if (mr.size + pendingMr.size >= MAXMR) break;
        const cur = eq > 0 ? heldVal(cd.s) / eq : 0;
        let add = cd.size - cur;
        if (add < 0.03) continue;
        if (gross + add > GROSSCAP) add = GROSSCAP - gross;
        if (add < 0.03) break;
        if (queueBuy(cd.s, eq * add)) {
          pendingMr.set(cd.s, { entryBar: i, entryResid: resid.get(cd.s)!, notional: eq * cd.size });
          gross += add;
        }
      }
    }

    // Sells never fund same-reply buys: when sells are queued, buys wait for the
    // next bar, where they are recomputed against the post-sell account.
    if (orders.length > 0) return orders;
    return buys;
  },
});
