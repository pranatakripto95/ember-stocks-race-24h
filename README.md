# Ember Stocks Race 24h

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/pranatakripto95/ember-stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/pranatakripto95/ember-stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

**Ember Tide** — a trading bot for the [make.fun stocks-race-24h-20261202-0400 bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400). It trades four tokenized US stocks/ETFs on Solana (xStocks NVDAX, QQQX, SPYX, TSLAX) against USDC, minute by minute, starting from 1,000 USDC of paper money.

## Strategy

One-minute bars of xStocks are mostly noise — the ETFs move ~1–2 bps a minute, NVDA/TSLA ~5–9 bps — while a full round trip costs ~42 bps in fees, slippage and impact. So Ember Tide trades rarely and only when the whole market agrees:

- **Breadth-confirmed slow trend**: enters only when at least two of the four symbols are in a multi-hour uptrend (180-bar return, 60-bar return, price above its 120-bar average with the 30-bar average above it), or when a single symbol's 3-hour return is more than 2.5x the normal entry bar.
- **Five tranches of 9%**: a probe, then adds as the trend confirms step by step (or on a pullback inside an intact uptrend bought back cheaper). Total position stays under the 50%-of-equity cap.
- **Scale out, then trail**: banks half the position at +100 bps, half of what is left at +200 bps, and lets the remainder ride under a peak-trailing exit (50–120 bps by asset volatility), with a hard stop 120–150 bps below cost and a trend-break exit.
- **Cooldown and cutoff**: 10 bars of cooling off after a full exit, and no new entries in the final hour, when a position has no time to pay its round-trip cost before the final flatten.

Per-symbol thresholds are scaled to each asset's own 1-minute volatility, so the volatile names get wider trails and wider entry bars than the ETFs.

## Dev grade (local, `grade-local --driver process`)

- **Net PnL: +$6.95 USDC** on the 24h dev window
- **27 trades** over all 4 symbols, max drawdown 0.54%
- Fees $3.27; net PnL at 2x fees still +$3.68

## Run

`main.ts` speaks `agent-fun/bars-replay/v1` (NDJSON on stdin/stdout) via the kit SDK shim copied byte-for-byte into `vendor/makefun-bars.ts`. Node 22, standard library only, fully deterministic — no clock, no environment, no randomness.

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
