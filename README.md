# Polymarket 5-Minute BTC Up/Down Paper Predictor

Live paper-trading dashboard for Polymarket `btc-updown-5m-<window_start>` markets. These markets resolve from the Chainlink BTC/USD 60-second TWAP: Up if the TWAP at the end of the window is greater than or equal to the TWAP at the start.

Six bots price that TWAP settlement. ChiefArbiterBot can lock a paper entry only inside the first 90 seconds. At 01:30 it freezes as `PASSED (90s CUTOFF)` if no positive-EV setup cleared. A process that wakes after 90 seconds marks the window `PASSED — JOINED AFTER 90s CUTOFF` and does not bet. A locked or passed call stays immutable in SQLite. The desk stays in paper mode.

## Settlement strike

- Preferred live and historical strike: Polymarket Gamma `eventMetadata.priceToBeat`, the official Chainlink 60s TWAP at the window start.
- Fallback: multi-exchange 60-second composite TWAP from Coinbase, Kraken, Bitstamp, and Binance.US.
- Terminal probability uses TWAP settlement variance, which is lower than spot variance over the same clock time.

## Sniper gates

A paper entry requires all of the following:

- calibrated win probability at or above the validation-tuned minimum
- positive expected value after a spread and slippage buffer
- entry price inside the risk guardrail
- specialist consensus, so one bot cannot turn a coin flip into a bet
- drawdown circuit breaker not tripped

Stake uses fractional Kelly, capped at 1.0%–1.5% of bankroll, halved after two consecutive losses.

## Walk-forward

The startup backtest pulls about 7 days of official Polymarket outcomes, CLOB prices at 30/45/60/75/90 seconds, and multi-exchange 1-minute candles. The split is chronological: 60% train, 20% validation, 20% untouched test. Gates are tuned on validation only. Entry prices are capped at 78¢.

## Run

```bash
npm install
npm run build
PORT=3000 npm start
```

The server binds to `0.0.0.0:$PORT`. `/healthz` stays independent of the background backtest.

## Resolution

Live rows are graded against Polymarket’s official Up/Down outcome. Exchange TWAP is used for the strike and the probability model, not to override the official result.
