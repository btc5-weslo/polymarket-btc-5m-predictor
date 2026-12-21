# Polymarket 5-Minute BTC Up/Down Paper Predictor

Live paper-trading dashboard for Polymarket `btc-updown-5m-<window_start>` markets. Six specialist bots vote every window. ArbiterBot locks UP or DOWN at 90 seconds elapsed, the locked call stays immutable, and SKIP is reserved for last-resort outages. Results are stored in SQLite.

## Run

```bash
npm install
npm run build
PORT=3000 npm start
```

The server binds to `0.0.0.0:$PORT`. The desk stays in paper mode and never places real orders.

## Data

- Polymarket Gamma and CLOB for the active 5-minute event, odds, and resolution
- Coinbase Exchange BTC-USD as the primary spot feed, with Kraken and Binance.US fallback
- Walk-forward backtests use real historical candles and Polymarket prices/resolutions, kept separate from live paper metrics

## Resolution

These markets settle on Chainlink BTC/USD 60-second TWAP. The desk records exchange open/close prices and grades against Polymarket’s outcome when the market is decided. Spot and official outcomes can disagree on tight windows.
