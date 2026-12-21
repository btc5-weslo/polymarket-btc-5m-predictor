import { fetchCandles, fetchPolymarketEvent, fetchSpotBook, fetchTicker, fetchTrades, windowStartUnix } from "./feeds.mjs";
import { loadModel } from "./db.mjs";
import { runEnsemble } from "./bots.mjs";
import { atr } from "./indicators.mjs";

const windowStart = windowStartUnix();
const [event, ticker, candles, book, trades] = await Promise.all([
  fetchPolymarketEvent(windowStart),
  fetchTicker(),
  fetchCandles({ granularity: 60, lookbackSec: 3 * 3600 }),
  fetchSpotBook(),
  fetchTrades(),
]);

if (!event.upTokenId || event.upPrice == null) throw new Error("Polymarket event missing odds/tokens");
if (!ticker.price) throw new Error("Ticker missing price");
if (candles.candles.length < 30) throw new Error("Not enough candles");
if (!book.bids.length || !trades.trades.length) throw new Error("Book/trades missing");

const model = loadModel();
const ctx = {
  spot: ticker.price,
  strike: candles.candles.find((c) => c.t === windowStart)?.o ?? ticker.price,
  secondsLeft: windowStart + 300 - Math.floor(Date.now() / 1000),
  candles1m: candles.candles,
  candles5m: [],
  book,
  trades: trades.trades,
  tradeSource: trades.source,
  polyUp: event.upPrice,
  polyDown: event.downPrice,
  polyUpOpen: event.upPrice,
  clobSpread: event.spread,
  atrPct: atr(candles.candles, 14) / ticker.price,
};
const ensemble = runEnsemble(ctx, model, 10000);
if (ensemble.votes.length !== 6) throw new Error("Expected 6 bots");
for (const vote of ensemble.votes) {
  if (!vote.id || !vote.rationale) throw new Error(`Incomplete vote from ${vote.id}`);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      slug: event.slug,
      title: event.title,
      polyUp: event.upPrice,
      polyDown: event.downPrice,
      ticker,
      candleSource: candles.source,
      candles: candles.candles.length,
      bookSource: book.source,
      tradeSource: trades.source,
      call: ensemble.arbiter.call,
      votes: ensemble.votes.map((v) => ({ id: v.id, vote: v.vote, confidence: Number(v.confidence.toFixed(3)) })),
    },
    null,
    2
  )
);
