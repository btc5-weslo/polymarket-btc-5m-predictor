# Polymarket 5-Minute BTC Up/Down Paper Predictor

Live paper-trading dashboard for Polymarket `btc-updown-5m-<window_start>` markets. Six strike-anchored bots feed ChiefArbiterBot. The arbiter locks UP or DOWN at 90 seconds elapsed, the locked call stays immutable, and SKIP is reserved for last-resort outages. Live rows are graded against Polymarket’s official resolution when it posts. Results are stored in SQLite.

## Team

- **StrikeOracleBot** — Student-t digital settlement probability from strike distance, Garman-Klass plus EWMA volatility, and z30/z60/z90 stability
- **MicroTrajectoryBot** — intra-window path, multi-horizon drift, EMA alignment, and VWAP distance
- **SmartMoneyBot** — Polymarket CLOB imbalance, odds drift, and fair-value divergence
- **CrossVenueFlowBot** — strike-anchored volume flow, CLV, and live multi-exchange lead-lag
- **VolatilityRegimeBot** — trend versus reversion regime, with trust factors for the arbiter
- **ChiefArbiterBot** — walk-forward stacked logistic model with a holdout-selected residual around the strongest specialist, plus Brier-skill downweighting

## Run

```bash
npm install
npm run build
PORT=3000 npm start
```

The server binds to `0.0.0.0:$PORT`. The desk stays in paper mode and never places real orders.

## Data

- Polymarket Gamma and CLOB for the active 5-minute event, odds, and resolution
- Coinbase, Kraken, Bitstamp, and Binance.US spot feeds
- Walk-forward backtests use real historical candles, Kraken path prices at 30s/60s/90s, and Polymarket prices as of the 90-second lock

## Resolution

These markets settle on Chainlink BTC/USD. The desk records exchange prices and grades against Polymarket’s official outcome when the market is decided.
