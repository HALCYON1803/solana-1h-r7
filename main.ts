// Solana 1H paper-trading bot, R7 design: a broad core plus a momentum sleeve.
// makefun anchor 1ab02ca7a125b1ff91b03f95a4868056cc1f4e91 round 35124220
//
// Strategy in one view (parameters chosen by walk-forward work on hourly
// bars; see the constants below for the exact values):
//   * Core (CORE_SHARE = 50% of equity): spread by strength across every
//     name that is both rising (EMA12 above EMA48) and positively scored.
//     Thin breadth parks part or all of a reduced core in the defensive
//     trio (SOL / WETH / JITOSOL) instead of buying a falling board.
//   * Sleeve (SLEEVE_SHARE = 45%): layered on top of the core, concentrated
//     in the three strongest positive momentum readings, also spread by
//     strength — so a leader held by both core and sleeve gets the largest
//     target, while the remaining ~5% stays as a cash/fee buffer.
//   * Cap (NAME_CAP = 25% per name): any target above the cap is clipped
//     and the excess recycled to positive names with headroom; whatever
//     cannot be placed stays in cash rather than breaching the cap.
//   * Brake (BRAKE_TRIGGER = 88% of peak equity): once equity slips under
//     that line, every target weight is halved, cutting gross exposure
//     until the book recovers — a drawdown guard, not a stop-out.
// Targets refresh every six bars (REFRESH_BARS), drift smaller than three
// percent (DRIFT_FLOOR) is left alone to avoid churn, and the single
// leading name is allowed to run up to its cap without being trimmed.
// Ranking blends an EMA12/EMA48 trend gate with 6/12/24-hour log returns.
// The bot is fully deterministic: it reads neither clock nor environment
// and uses no randomness anywhere.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- Fixed parameters -------------------------------------------------------

const UNIVERSE = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const PARKING = ['SOL', 'WETH', 'JITOSOL'];
const CORE_SHARE = 0.50;
const SLEEVE_SHARE = 0.45;
const NAME_CAP = 0.25;
const REFRESH_BARS = 6;
const DRIFT_FLOOR = 0.03;
const BRAKE_TRIGGER = 0.88;
const SLIP_BPS = 500;
const HISTORY_LIMIT = 200;
const MIN_HISTORY = 8;
const MIN_BUY_UNITS = 1_000_000;
const MAX_ORDERS = 16;

// ---- Mutable bookkeeping ----------------------------------------------------

const priceHistory = new Map<string, number[]>();
let equityPeak = 0;
let desiredWeights = new Map<string, number>();
let weightsStampedAt = -1_000_000;

// ---- Signal maths -----------------------------------------------------------

interface RankedName {
  ticker: string;
  strength: number;
  rising: boolean;
}

// Exponential moving average over the whole stored window, seeded with the
// oldest observation.
function expMovingAvg(series: number[], span: number): number {
  if (series.length === 0) return 0;
  const smoothing = 2 / (span + 1);
  let estimate = series[0]!;
  for (let idx = 1; idx < series.length; idx++) {
    estimate = series[idx]! * smoothing + estimate * (1 - smoothing);
  }
  return estimate;
}

// Log return between the latest close and the close `horizon` bars earlier.
function horizonLogReturn(series: number[], horizon: number): number {
  const count = series.length;
  if (count <= horizon) return 0;
  const earlier = series[count - 1 - horizon]!;
  const latest = series[count - 1]!;
  if (earlier <= 0 || latest <= 0) return 0;
  return Math.log(latest / earlier);
}

// Score every name with enough history and return them strongest first.
// Strength mixes horizon-scaled momentum (short horizons weigh most) with a
// bonus proportional to how far the fast EMA sits above the slow one.
function rankNames(): RankedName[] {
  const ranked: RankedName[] = [];
  for (const ticker of UNIVERSE) {
    const series = priceHistory.get(ticker) ?? [];
    if (series.length < MIN_HISTORY) continue;
    const fastAvg = expMovingAvg(series, 12);
    const slowAvg = expMovingAvg(series, 48);
    const momentum =
      horizonLogReturn(series, 6) / Math.sqrt(6) * 0.5 +
      horizonLogReturn(series, 12) / Math.sqrt(12) * 0.3 +
      horizonLogReturn(series, 24) / Math.sqrt(24) * 0.2;
    const trendBonus = slowAvg > 0 ? (fastAvg / slowAvg - 1) * 2 : 0;
    ranked.push({ ticker, strength: momentum + trendBonus, rising: fastAvg > slowAvg });
  }
  return ranked.sort((left, right) => right.strength - left.strength);
}

// ---- Target weights ---------------------------------------------------------

// Add `amount` onto whatever weight a ticker already carries.
function bumpWeight(weights: Map<string, number>, ticker: string, amount: number): void {
  weights.set(ticker, (weights.get(ticker) ?? 0) + amount);
}

// Spread `budget` across `names` in proportion to their strength.
function spreadByStrength(
  weights: Map<string, number>,
  names: RankedName[],
  budget: number,
): void {
  const strengthSum = names.reduce((acc, name) => acc + name.strength, 0);
  for (const name of names) {
    bumpWeight(weights, name.ticker, (budget * name.strength) / strengthSum);
  }
}

// Park `budget` evenly across the defensive trio.
function parkDefensively(weights: Map<string, number>, budget: number): void {
  for (const ticker of PARKING) {
    bumpWeight(weights, ticker, budget / PARKING.length);
  }
}

// Enforce the per-name cap, recycling clipped excess into names that still
// have headroom (positive strength only, shared by strength). A handful of
// passes is plenty for seven names; leftover excess simply stays in cash.
function enforceCap(weights: Map<string, number>, ranked: RankedName[]): void {
  for (let pass = 0; pass < 4; pass++) {
    let clipped = 0;
    for (const [ticker, weight] of weights) {
      if (weight > NAME_CAP) {
        clipped += weight - NAME_CAP;
        weights.set(ticker, NAME_CAP);
      }
    }
    if (clipped <= 1e-9) break;
    const headroom = ranked.filter(
      (name) => (weights.get(name.ticker) ?? 0) < NAME_CAP - 1e-9 && name.strength > 0,
    );
    if (headroom.length === 0) break;
    const strengthSum = headroom.reduce((acc, name) => acc + name.strength, 0);
    for (const name of headroom) {
      const share = (clipped * name.strength) / strengthSum;
      const roomLeft = NAME_CAP - (weights.get(name.ticker) ?? 0);
      bumpWeight(weights, name.ticker, Math.min(share, roomLeft));
    }
  }
}

// Build the full target-weight map for the current bar.
//
// Core breadth drives the shape: with at least three rising, positive names
// the whole core follows them; with only one or two, half the core follows
// and half parks defensively; with none, a reduced core parks defensively
// rather than buying into a falling board. The sleeve then layers onto the
// three strongest positive names. Finally the cap is enforced and, when the
// drawdown brake is engaged (equity below BRAKE_TRIGGER of its running
// peak), every weight is halved in one step: relative ranking is preserved,
// only gross exposure shrinks, so the rebalance that follows sells roughly
// half of each overweight name (subject to the drift floor) and buys stop
// until targets are refreshed above the trigger again. The brake is checked
// only when targets refresh, not intra-refresh, which keeps it from
// whipsawing on a single noisy bar.
function buildWeights(state: BarsState): Map<string, number> {
  const ranked = rankNames();
  const weights = new Map<string, number>();
  if (ranked.length === 0) return weights;

  const equityNow = Number(state.equity);
  const brakeFactor = equityPeak > 0 && equityNow < BRAKE_TRIGGER * equityPeak ? 0.5 : 1;

  const leaders = ranked.filter((name) => name.rising && name.strength > 0);
  if (leaders.length >= 3) {
    spreadByStrength(weights, leaders, CORE_SHARE);
  } else if (leaders.length > 0) {
    spreadByStrength(weights, leaders, CORE_SHARE * 0.5);
    parkDefensively(weights, CORE_SHARE * 0.5);
  } else {
    parkDefensively(weights, CORE_SHARE * 0.6);
  }

  const sleeveNames = ranked.slice(0, 3).filter((name) => name.strength > 0);
  if (sleeveNames.length > 0) {
    spreadByStrength(weights, sleeveNames, SLEEVE_SHARE);
  }

  enforceCap(weights, ranked);

  if (brakeFactor !== 1) {
    for (const [ticker, weight] of weights) weights.set(ticker, weight * brakeFactor);
  }
  return weights;
}

// ---- Market data helpers ----------------------------------------------------

// Latest close for a ticker, converted from scaled integer units to a plain
// price; null when the bar or its metadata is missing.
function latestClose(state: BarsState, ticker: string): number | null {
  const bar = state.latest.get(ticker);
  const meta = state.symbols.get(ticker);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

// Append this batch's closes to the rolling history (warm-up bars count too,
// they are what seeds the EMAs) and trim each series to the storage limit.
function recordCloses(state: BarsState): void {
  for (const ticker of UNIVERSE) {
    const close = latestClose(state, ticker);
    if (close === null || !(close > 0)) continue;
    const series = priceHistory.get(ticker) ?? [];
    series.push(close);
    if (series.length > HISTORY_LIMIT) series.shift();
    priceHistory.set(ticker, series);
  }
}

// ---- Order construction -----------------------------------------------------

// Trim overweight holdings back toward target. The single strongest name is
// exempt up to the cap, so a winning position is not sold down merely
// because its target weight lagged its run.
function collectSells(
  state: BarsState,
  equityNow: number,
  champion: string | null,
): OrderInput[] {
  const sells: OrderInput[] = [];
  for (const ticker of UNIVERSE) {
    const holding = state.positions.get(ticker);
    if (!holding || holding.qty <= 0n) continue;
    const heldValue = Number(state.value(ticker, holding.qty));
    const heldWeight = heldValue / equityNow;
    let wantedWeight = desiredWeights.get(ticker) ?? 0;
    if (ticker === champion) {
      wantedWeight = Math.max(wantedWeight, Math.min(heldWeight, NAME_CAP));
    }
    const surplusWeight = heldWeight - wantedWeight;
    if (surplusWeight < DRIFT_FLOOR) continue;
    const surplusValue = surplusWeight * equityNow;
    const sellQty =
      (holding.qty * BigInt(Math.floor(surplusValue))) /
      BigInt(Math.max(1, Math.floor(heldValue)));
    if (sellQty <= 0n) continue;
    sells.push({ side: 'sell', symbol: ticker, qty: sellQty, max_slippage_bps: SLIP_BPS });
  }
  return sells;
}

// Top up underweight names, strongest first, spending only cash already on
// hand (minus a small fee buffer) and never beyond the harness weight room.
// Sale proceeds from this same reply cannot fund these buys, which is why
// execution runs every bar even though targets refresh less often.
function collectBuys(
  state: BarsState,
  equityNow: number,
  ranked: RankedName[],
  alreadyQueued: number,
): OrderInput[] {
  const buys: OrderInput[] = [];
  let spendableCash = Number(state.cash);
  for (const name of ranked) {
    const wantedWeight = desiredWeights.get(name.ticker) ?? 0;
    if (wantedWeight <= 0) continue;
    const holding = state.positions.get(name.ticker);
    const heldValue = holding ? Number(state.value(name.ticker, holding.qty)) : 0;
    const shortfall = wantedWeight * equityNow - heldValue;
    if (shortfall < DRIFT_FLOOR * equityNow) continue;
    const roomUnits = Number(state.weightRoom(name.ticker));
    const spend = Math.min(shortfall, roomUnits, spendableCash * 0.98);
    if (spend < MIN_BUY_UNITS) continue;
    buys.push({
      side: 'buy',
      symbol: name.ticker,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: SLIP_BPS,
    });
    spendableCash -= spend;
    if (alreadyQueued + buys.length >= MAX_ORDERS) break;
  }
  return buys;
}

// ---- Main loop --------------------------------------------------------------

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    recordCloses(state);

    const equityNow = Number(state.equity);
    if (equityNow > equityPeak) equityPeak = equityNow;
    if (state.warmingUp) return [];

    if (state.seq - weightsStampedAt >= REFRESH_BARS || desiredWeights.size === 0) {
      desiredWeights = buildWeights(state);
      weightsStampedAt = state.seq;
    }
    if (desiredWeights.size === 0 || equityNow <= 0) return [];

    const ranked = rankNames();
    const champion =
      ranked.length > 0 && ranked[0]!.strength > 0 ? ranked[0]!.ticker : null;

    const sells = collectSells(state, equityNow, champion);
    const buys = collectBuys(state, equityNow, ranked, sells.length);
    return [...sells, ...buys].slice(0, MAX_ORDERS);
  },
});
