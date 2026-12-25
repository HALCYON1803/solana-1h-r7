# Solana 1H R7 — Core + Sleeve Momentum

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/HALCYON1803/solana-1h-r7/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/HALCYON1803/solana-1h-r7/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`), 7 symbols: FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF. Paper money only.

## Strategy (R7)

- **Signals:** EMA12 vs EMA48 trend gate + blended 6/12/24h log momentum.
- **Core 50%** of equity across trend-positive names (score-weighted); thin
  breadth parks half the core in SOL/WETH/JITOSOL, no breadth parks 30% there.
- **Sleeve 45%** to the top-3 momentum names with positive score.
- **25% cap** per symbol, clipped excess redistributed in score order.
- Targets refresh every 6 bars; deltas under 3% of equity are ignored.
- The #1 momentum winner is allowed to run up to the cap before trimming.
- **Drawdown brake:** gross exposure halves below 88% of peak equity.

Dev window (kit grade-local, process driver): net −3.70% vs buy-and-hold
−8.69%, max drawdown 4.78%, 24 trades, guardrail compliant.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is; the bot speaks the
bars-replay line protocol on stdin/stdout via `vendor/makefun-bars.ts`
(the kit SDK, vendored unchanged).

MIT licensed.
