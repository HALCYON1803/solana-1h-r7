// R7 core+sleeve momentum bot — Solana 1H Bar Paper (agent-fun/bars-replay/v1).
// makefun anchor 1ab02ca7a125b1ff91b03f95a4868056cc1f4e91 round 35124220
//
// Design (walk-forward selected on hourly bars, 7 symbols):
//   core 50% of equity spread over trend-positive symbols, sleeve 45% to the
//   top-3 momentum names, 25% cap per symbol, rebalance targets every 6 bars,
//   ignore deltas under 3% of equity, let the #1 momentum winner run to cap,
//   halve gross when equity falls below 88% of its peak (drawdown brake).
// Signals: EMA12 vs EMA48 trend gate + blended 6/12/24h log momentum.
// Deterministic: no clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const DEFENSIVE = ['SOL', 'WETH', 'JITOSOL'];
const CORE_W = 0.50;
const SLEEVE_W = 0.45;
const CAP_W = 0.25;
const REBALANCE_EVERY = 6;
const MIN_DELTA_W = 0.03;
const BRAKE_AT = 0.88;
const SLIPPAGE_BPS = 500;

const closes = new Map<string, number[]>();
let peakEquity = 0;
let targets = new Map<string, number>(); // symbol -> target weight of equity
let lastTargetSeq = -1_000_000;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function logRet(values: number[], lookback: number): number {
  const n = values.length;
  if (n <= lookback) return 0;
  const a = values[n - 1 - lookback]!;
  const b = values[n - 1]!;
  if (a <= 0 || b <= 0) return 0;
  return Math.log(b / a);
}

interface Signal { symbol: string; score: number; trendUp: boolean }

function signals(): Signal[] {
  const out: Signal[] = [];
  for (const symbol of SYMBOLS) {
    const h = closes.get(symbol) ?? [];
    if (h.length < 8) continue;
    const fast = ema(h, 12);
    const slow = ema(h, 48);
    const trendUp = fast > slow;
    // Momentum blend, vol-normalised crudely by sqrt of horizon.
    const mom =
      logRet(h, 6) / Math.sqrt(6) * 0.5 +
      logRet(h, 12) / Math.sqrt(12) * 0.3 +
      logRet(h, 24) / Math.sqrt(24) * 0.2;
    const trendBoost = slow > 0 ? (fast / slow - 1) * 2 : 0;
    out.push({ symbol, score: mom + trendBoost, trendUp });
  }
  return out.sort((a, b) => b.score - a.score);
}

function computeTargets(state: BarsState): Map<string, number> {
  const sigs = signals();
  const t = new Map<string, number>();
  if (sigs.length === 0) return t;

  const equity = Number(state.equity);
  const brake = peakEquity > 0 && equity < BRAKE_AT * peakEquity ? 0.5 : 1;

  // Core: 50% over trend-positive names weighted by positive score; if the
  // whole board trends down, park the core in the defensive trio instead of
  // chasing falling knives (core_floor behaviour).
  const positive = sigs.filter((s) => s.trendUp && s.score > 0);
  if (positive.length >= 3) {
    const total = positive.reduce((a, s) => a + s.score, 0);
    for (const s of positive) t.set(s.symbol, (CORE_W * s.score) / total);
  } else if (positive.length > 0) {
    // Thin breadth: half core into the leaders, half parked defensively.
    const total = positive.reduce((a, s) => a + s.score, 0);
    for (const s of positive) t.set(s.symbol, (CORE_W * 0.5 * s.score) / total);
    for (const s of DEFENSIVE) t.set(s, (t.get(s) ?? 0) + (CORE_W * 0.5) / DEFENSIVE.length);
  } else {
    for (const s of DEFENSIVE) t.set(s, (CORE_W * 0.6) / DEFENSIVE.length);
  }

  // Sleeve: 45% to top-3 momentum, score-weighted, only if score > 0.
  const top = sigs.slice(0, 3).filter((s) => s.score > 0);
  if (top.length > 0) {
    const total = top.reduce((a, s) => a + s.score, 0);
    for (const s of top) t.set(s.symbol, (t.get(s.symbol) ?? 0) + (SLEEVE_W * s.score) / total);
  }

  // Cap each name at 25%; redistribute the clipped excess to uncapped names
  // in score order so gross exposure is preserved where the cap allows.
  for (let pass = 0; pass < 4; pass++) {
    let excess = 0;
    for (const [sym, w] of t) {
      if (w > CAP_W) { excess += w - CAP_W; t.set(sym, CAP_W); }
    }
    if (excess <= 1e-9) break;
    const room = sigs.filter((s) => (t.get(s.symbol) ?? 0) < CAP_W - 1e-9 && s.score > 0);
    if (room.length === 0) break;
    const total = room.reduce((a, s) => a + s.score, 0);
    for (const s of room) {
      const add = Math.min((excess * s.score) / total, CAP_W - (t.get(s.symbol) ?? 0));
      t.set(s.symbol, (t.get(s.symbol) ?? 0) + add);
    }
  }

  if (brake !== 1) for (const [sym, w] of t) t.set(sym, w * brake);
  return t;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    // Record history first (warm-up bars included).
    for (const symbol of SYMBOLS) {
      const p = priceOf(state, symbol);
      if (p === null || !(p > 0)) continue;
      const h = closes.get(symbol) ?? [];
      h.push(p);
      if (h.length > 200) h.shift();
      closes.set(symbol, h);
    }
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];

    // Refresh targets every 6 bars; execute toward them every bar so sells
    // from one bar can fund buys on the next (same-reply sells do not).
    if (state.seq - lastTargetSeq >= REBALANCE_EVERY || targets.size === 0) {
      targets = computeTargets(state);
      lastTargetSeq = state.seq;
    }
    if (targets.size === 0 || equity <= 0) return [];

    const sigs = signals();
    const leader = sigs.length > 0 && sigs[0]!.score > 0 ? sigs[0]!.symbol : null;
    const orders: OrderInput[] = [];
    let cashLeft = Number(state.cash);

    // Sells first: overweight names, except the momentum leader which is
    // allowed to run up to the cap before being trimmed (winner let-run).
    for (const symbol of SYMBOLS) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n) continue;
      const heldValue = Number(state.value(symbol, pos.qty));
      const heldW = heldValue / equity;
      let targetW = targets.get(symbol) ?? 0;
      if (symbol === leader) targetW = Math.max(targetW, Math.min(heldW, CAP_W));
      const excessW = heldW - targetW;
      if (excessW < MIN_DELTA_W) continue;
      const sellValue = excessW * equity;
      const qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(heldValue)));
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }

    // Buys: underweight names in momentum order, bounded by cash on hand
    // (keep a small buffer for fees) and by the harness weight room.
    for (const s of sigs) {
      const targetW = targets.get(s.symbol) ?? 0;
      if (targetW <= 0) continue;
      const pos = state.positions.get(s.symbol);
      const heldValue = pos ? Number(state.value(s.symbol, pos.qty)) : 0;
      const deficit = targetW * equity - heldValue;
      if (deficit < MIN_DELTA_W * equity) continue;
      const room = Number(state.weightRoom(s.symbol));
      const spend = Math.min(deficit, room, cashLeft * 0.98);
      if (spend < 1_000_000) continue; // min notional $1 in quote units
      orders.push({
        side: 'buy',
        symbol: s.symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
      if (orders.length >= 16) break;
    }
    return orders.slice(0, 16);
  },
});
