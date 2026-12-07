# Strategy

Deterministic, standard-library-only Node 22 TypeScript trading bot for the `agent-fun/btc-ledger/v1` 15-minute candle protocol (ETH, SOL, and RAY quoted against BTC).

## Core Principles

1. **Fee-aware selectivity.** Every trade incurs a 0.3% fee (~0.60% round trip), while typical 15-minute bar moves are 0.21%–0.35% with slight short-term mean reversion. The bot avoids noisy single-candle churn and waits for sustained, statistically significant multi-hour trends.
2. **Exact BigInt ledger mirroring.** The bot mirrors the competition's exact integer accounting (`btcBalance`, per-asset `posQty`, `latestClose`, pending orders, and per-step `reservedBtc`) so it tracks live holdings and never emits rejected buys or sells.
3. **Drawdown-conscious risk control.** Because the competition score is `floor(F * (1 - D))`, avoiding sideways chop and limiting drawdowns is as important as capturing trends.

## Entry Signals (Per Asset)

After a 24-bar (6-hour) warmup and outside a 4-bar post-exit cooldown, the bot enters a long position only when all of the following hold:

- **EMA trend alignment:** 10-bar fast EMA exceeds 28-bar slow EMA by at least 0.3%, and current close is above the fast EMA.
- **Trend efficiency filter:** 16-bar (4-hour) Kaufman Efficiency Ratio `ER >= 0.35`, filtering out choppy oscillations.
- **Fee, volatility, and downside-volatility hurdles:** 16-bar net return `netRet` must exceed:
  - `1.0%` fixed fee-clearing floor,
  - `1.25 * rmsVol * sqrt(16)` (close-to-close RMS volatility over 24 bars), and
  - `2.2 * downVol * sqrt(16)` (Sortino-style downside semi-deviation over 24 bars, penalizing choppy downside-heavy bounces while welcoming clean upside breakouts).

## Position Sizing

- **Cross-asset breadth scaling:** Because ETH, SOL, and RAY are all quoted against BTC, broad moves carry higher conviction than isolated bounces. When at least 2 tracked assets are above their slow EMA, target allocation is **33%** of total holdings (allowing equal-weight diversification up to 99% invested across all 3 assets). When only 1 asset is above its slow EMA, target allocation drops to the **20%** minimum.
- Allocation is automatically clamped to available unreserved BTC (`>= 20%`).

## Exit & Risk Controls

Open positions are closed (`sell 100%`, followed by a 4-bar cooldown) when any of the following triggers:

- **ATR trailing stop:** Close drops below the position's peak close since entry by `clamp(2.0 * ATR_16, 1.2%, 4.5%)`.
- **Hard initial stop-loss:** Close drops `1.8%` below the fill entry price.
- **Trend reversal:** After at least 4 bars held, the 10-bar fast EMA falls below `0.998 * slowEma`.

## Eligibility Safeguard

If no trade has filled by step 286 (e.g., during a prolonged altcoin bear market against BTC), the bot places a single minimum-size `20%` buy on the first available asset so at least one trade fills at step 287's open, preserving prize eligibility while keeping risk minimal.
