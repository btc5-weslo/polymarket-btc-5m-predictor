const UA = "Mozilla/5.0 (compatible; BTC5mPaperPredictor/1.0; +https://polymarket.com)";

export function windowStartUnix(unixSeconds = Math.floor(Date.now() / 1000)) {
  return Math.floor(unixSeconds / 300) * 300;
}

export function slugFor(windowStart) {
  return `btc-updown-5m-${windowStart}`;
}

export function eventUrl(windowStart) {
  return `https://polymarket.com/event/${slugFor(windowStart)}`;
}

async function fetchJson(url, { timeout = 10000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return [];
    }
  }
  return [];
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function fetchPolymarketEvent(windowStart) {
  const slug = slugFor(windowStart);
  const data = await fetchJson(`https://gamma-api.polymarket.com/events?slug=${slug}`);
  if (!Array.isArray(data) || !data.length) {
    throw new Error(`No Polymarket event for ${slug}`);
  }
  const event = data[0];
  const market = event.markets?.[0];
  if (!market) throw new Error(`Event ${slug} has no market`);
  const outcomes = parseJsonArray(market.outcomes);
  const prices = parseJsonArray(market.outcomePrices).map(num);
  const tokens = parseJsonArray(market.clobTokenIds);
  const upIdx = Math.max(0, outcomes.findIndex((o) => String(o).toLowerCase() === "up"));
  const downIdx = Math.max(0, outcomes.findIndex((o) => String(o).toLowerCase() === "down"));
  const upPrice = prices[upIdx] ?? null;
  const downPrice = prices[downIdx] ?? null;
  let polyOutcome = null;
  const closed = Boolean(event.closed || market.closed || market.resolutionStatus === "resolved");
  const windowEnded = Date.now() / 1000 >= windowStart + 300;
  const decisive = upPrice != null && downPrice != null && (upPrice >= 0.95 || downPrice >= 0.95);
  if (closed || decisive || (windowEnded && upPrice != null && downPrice != null && (upPrice >= 0.9 || downPrice >= 0.9))) {
    if (upPrice != null && downPrice != null) {
      if (upPrice > downPrice && upPrice >= 0.9) polyOutcome = "UP";
      else if (downPrice > upPrice && downPrice >= 0.9) polyOutcome = "DOWN";
    }
  }
  return {
    slug,
    title: event.title || market.question,
    url: eventUrl(windowStart),
    windowStart,
    endDate: event.endDate || market.endDate,
    closed,
    active: Boolean(event.active),
    resolutionStatus: market.resolutionStatus || null,
    upTokenId: tokens[upIdx] || null,
    downTokenId: tokens[downIdx] || null,
    upPrice,
    downPrice,
    bestBid: num(market.bestBid),
    bestAsk: num(market.bestAsk),
    spread: num(market.spread),
    lastTradePrice: num(market.lastTradePrice),
    liquidity: num(market.liquidityNum ?? market.liquidity),
    volume: num(market.volumeNum ?? market.volume),
    polyOutcome,
    raw: { eventId: event.id, marketId: market.id, conditionId: market.conditionId },
  };
}

function sortBookSide(levels, side) {
  const parsed = (levels || [])
    .map((lvl) => ({
      price: num(lvl.price ?? lvl[0]),
      size: num(lvl.size ?? lvl[1]),
    }))
    .filter((lvl) => lvl.price != null && lvl.size != null);
  parsed.sort((a, b) => (side === "bid" ? b.price - a.price : a.price - b.price));
  return parsed;
}

export async function fetchClobBook(tokenId) {
  if (!tokenId) return null;
  const book = await fetchJson(`https://clob.polymarket.com/book?token_id=${tokenId}`);
  const bids = sortBookSide(book.bids, "bid");
  const asks = sortBookSide(book.asks, "ask");
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const mid = bestBid != null && bestAsk != null ? (bestBid + bestAsk) / 2 : bestBid ?? bestAsk;
  return {
    bids,
    asks,
    bestBid,
    bestAsk,
    mid,
    spread: bestBid != null && bestAsk != null ? bestAsk - bestBid : null,
    lastTradePrice: num(book.last_trade_price ?? book.lastTradePrice),
  };
}

export async function fetchClobMidpoint(tokenId) {
  if (!tokenId) return null;
  const data = await fetchJson(`https://clob.polymarket.com/midpoint?token_id=${tokenId}`);
  return num(data.mid);
}

export async function fetchPriceHistory(tokenId, { interval = "6h", bucketSeconds = 60 } = {}) {
  if (!tokenId) return [];
  const url = `https://data-api.polymarket.com/v2/prices-history?tokenId=${encodeURIComponent(tokenId)}&interval=${interval}&bucketSeconds=${bucketSeconds}`;
  const data = await fetchJson(url, { timeout: 12000 });
  return Array.isArray(data?.data) ? data.data : [];
}

export function priceAtOrBefore(history, ts) {
  let chosen = null;
  for (const point of history) {
    if (point.timestamp <= ts) chosen = point;
    else break;
  }
  return chosen ? num(chosen.price) : null;
}

function normalizeCoinbaseCandles(rows) {
  return (rows || [])
    .map((r) => ({
      t: Number(r[0]),
      l: Number(r[1]),
      h: Number(r[2]),
      o: Number(r[3]),
      c: Number(r[4]),
      v: Number(r[5]),
    }))
    .filter((c) => Number.isFinite(c.t) && Number.isFinite(c.c))
    .sort((a, b) => a.t - b.t);
}

function normalizeKrakenCandles(rows) {
  return (rows || [])
    .map((r) => ({
      t: Number(r[0]),
      o: Number(r[1]),
      h: Number(r[2]),
      l: Number(r[3]),
      c: Number(r[4]),
      v: Number(r[6]),
    }))
    .filter((c) => Number.isFinite(c.t) && Number.isFinite(c.c))
    .sort((a, b) => a.t - b.t);
}

function normalizeBinanceCandles(rows) {
  return (rows || [])
    .map((r) => ({
      t: Math.floor(Number(r[0]) / 1000),
      o: Number(r[1]),
      h: Number(r[2]),
      l: Number(r[3]),
      c: Number(r[4]),
      v: Number(r[5]),
    }))
    .filter((c) => Number.isFinite(c.t) && Number.isFinite(c.c))
    .sort((a, b) => a.t - b.t);
}

async function coinbaseTicker() {
  const data = await fetchJson("https://api.exchange.coinbase.com/products/BTC-USD/ticker");
  return {
    source: "coinbase",
    price: num(data.price),
    bid: num(data.bid),
    ask: num(data.ask),
    time: data.time || new Date().toISOString(),
  };
}

async function krakenTicker() {
  const data = await fetchJson("https://api.kraken.com/0/public/Ticker?pair=XBTUSD");
  const row = data.result?.XXBTZUSD;
  if (!row) throw new Error("Kraken ticker missing");
  return {
    source: "kraken",
    price: num(row.c?.[0]),
    bid: num(row.b?.[0]),
    ask: num(row.a?.[0]),
    time: new Date().toISOString(),
  };
}

async function binanceTicker() {
  const data = await fetchJson("https://api.binance.us/api/v3/ticker/bookTicker?symbol=BTCUSD");
  const bid = num(data.bidPrice);
  const ask = num(data.askPrice);
  return {
    source: "binanceus",
    price: bid != null && ask != null ? (bid + ask) / 2 : num(data.bidPrice),
    bid,
    ask,
    time: new Date().toISOString(),
  };
}

export async function fetchTicker() {
  const errors = [];
  for (const fn of [coinbaseTicker, krakenTicker, binanceTicker]) {
    try {
      const tick = await fn();
      if (tick.price) return tick;
    } catch (err) {
      errors.push(`${fn.name}: ${err.message}`);
    }
  }
  throw new Error(`All ticker sources failed: ${errors.join(" | ")}`);
}

async function coinbaseCandlesRange(granularity, startSec, endSec) {
  const out = [];
  const step = granularity * 300;
  for (let cursor = startSec; cursor < endSec; cursor += step) {
    const chunkEnd = Math.min(endSec, cursor + step);
    const startIso = new Date(cursor * 1000).toISOString();
    const endIso = new Date(chunkEnd * 1000).toISOString();
    const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${granularity}&start=${startIso}&end=${endIso}`;
    const rows = await fetchJson(url);
    out.push(...normalizeCoinbaseCandles(rows));
  }
  const map = new Map();
  for (const c of out) map.set(c.t, c);
  return [...map.values()].sort((a, b) => a.t - b.t);
}

async function krakenCandles(intervalMin) {
  const data = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=${intervalMin}`);
  return normalizeKrakenCandles(data.result?.XXBTZUSD || []);
}

async function binanceCandles(interval, limit = 1000) {
  const rows = await fetchJson(
    `https://api.binance.us/api/v3/klines?symbol=BTCUSD&interval=${interval}&limit=${limit}`
  );
  return normalizeBinanceCandles(rows);
}

export async function fetchCandles({ granularity = 60, lookbackSec = 6 * 3600 } = {}) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - lookbackSec;
  const errors = [];
  try {
    const candles = await coinbaseCandlesRange(granularity, start, end + granularity);
    if (candles.length) return { source: "coinbase", candles };
  } catch (err) {
    errors.push(`coinbase: ${err.message}`);
  }
  try {
    const intervalMin = granularity === 300 ? 5 : 1;
    const candles = (await krakenCandles(intervalMin)).filter((c) => c.t >= start);
    if (candles.length) return { source: "kraken", candles };
  } catch (err) {
    errors.push(`kraken: ${err.message}`);
  }
  try {
    const interval = granularity === 300 ? "5m" : "1m";
    const candles = (await binanceCandles(interval, 1000)).filter((c) => c.t >= start);
    if (candles.length) return { source: "binanceus", candles };
  } catch (err) {
    errors.push(`binanceus: ${err.message}`);
  }
  throw new Error(`All candle sources failed: ${errors.join(" | ")}`);
}

async function coinbaseBook() {
  const data = await fetchJson("https://api.exchange.coinbase.com/products/BTC-USD/book?level=2");
  const bids = sortBookSide(data.bids, "bid");
  const asks = sortBookSide(data.asks, "ask");
  return { source: "coinbase", bids, asks };
}

async function krakenBook() {
  const data = await fetchJson("https://api.kraken.com/0/public/Depth?pair=XBTUSD&count=25");
  const row = data.result?.XXBTZUSD;
  return {
    source: "kraken",
    bids: sortBookSide(row?.bids, "bid"),
    asks: sortBookSide(row?.asks, "ask"),
  };
}

async function binanceBook() {
  const data = await fetchJson("https://api.binance.us/api/v3/depth?symbol=BTCUSD&limit=25");
  return {
    source: "binanceus",
    bids: sortBookSide(data.bids, "bid"),
    asks: sortBookSide(data.asks, "ask"),
  };
}

export async function fetchSpotBook() {
  const errors = [];
  for (const fn of [coinbaseBook, krakenBook, binanceBook]) {
    try {
      const book = await fn();
      if (book.bids.length && book.asks.length) return book;
    } catch (err) {
      errors.push(`${fn.name}: ${err.message}`);
    }
  }
  throw new Error(`All order books failed: ${errors.join(" | ")}`);
}

async function coinbaseTrades() {
  const rows = await fetchJson("https://api.exchange.coinbase.com/products/BTC-USD/trades?limit=200");
  return {
    source: "coinbase",
    trades: (rows || []).map((t) => ({
      price: num(t.price),
      size: num(t.size),
      // Coinbase side is the maker side; aggressive buy is taker vs sell maker? 
      // Coinbase docs: side is maker side. If maker is sell, taker bought.
      side: t.side === "sell" ? "buy" : "sell",
      time: t.time,
    })),
  };
}

async function krakenTrades() {
  const data = await fetchJson("https://api.kraken.com/0/public/Trades?pair=XBTUSD");
  const rows = data.result?.XXBTZUSD || [];
  return {
    source: "kraken",
    trades: rows.slice(-200).map((t) => ({
      price: num(t[0]),
      size: num(t[1]),
      side: t[3] === "b" ? "buy" : "sell",
      time: new Date(Number(t[2]) * 1000).toISOString(),
    })),
  };
}

async function binanceTrades() {
  const rows = await fetchJson("https://api.binance.us/api/v3/trades?symbol=BTCUSD&limit=200");
  return {
    source: "binanceus",
    trades: (rows || []).map((t) => ({
      price: num(t.price),
      size: num(t.qty),
      side: t.isBuyerMaker ? "sell" : "buy",
      time: new Date(t.time).toISOString(),
    })),
  };
}

export async function fetchTrades() {
  const errors = [];
  for (const fn of [coinbaseTrades, krakenTrades, binanceTrades]) {
    try {
      const flow = await fn();
      if (flow.trades.length) return flow;
    } catch (err) {
      errors.push(`${fn.name}: ${err.message}`);
    }
  }
  throw new Error(`All trade sources failed: ${errors.join(" | ")}`);
}

export function bookImbalance(book, levels = 10) {
  if (!book) return 0;
  const bid = book.bids.slice(0, levels).reduce((a, l) => a + l.size, 0);
  const ask = book.asks.slice(0, levels).reduce((a, l) => a + l.size, 0);
  const tot = bid + ask;
  return tot ? (bid - ask) / tot : 0;
}

export function tradeFlow(trades) {
  let buy = 0;
  let sell = 0;
  for (const t of trades || []) {
    const notional = (t.price || 0) * (t.size || 0);
    if (t.side === "buy") buy += notional;
    else sell += notional;
  }
  const tot = buy + sell;
  return {
    buy,
    sell,
    delta: buy - sell,
    imbalance: tot ? (buy - sell) / tot : 0,
    volume: tot,
  };
}

export function candleAt(candles, ts) {
  return candles.find((c) => c.t === ts) || null;
}

export function candlesUntil(candles, tsExclusive) {
  return candles.filter((c) => c.t < tsExclusive);
}
