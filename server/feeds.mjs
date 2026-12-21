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

async function fetchJson(url, { timeout = 4000, retries = 2 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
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
    } catch (err) {
      lastErr = err;
      if (attempt === retries || (err.status && err.status < 500 && err.status !== 429)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

export function officialPolymarketOutcome({ closed, resolutionStatus, upPrice, downPrice } = {}) {
  const resolved = Boolean(closed) || String(resolutionStatus || "").toLowerCase() === "resolved";
  if (!resolved || upPrice == null || downPrice == null) return null;
  if (upPrice >= 0.99 && downPrice <= 0.01) return "UP";
  if (downPrice >= 0.99 && upPrice <= 0.01) return "DOWN";
  return null;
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
  const closed = Boolean(event.closed || market.closed);
  const resolutionStatus = market.resolutionStatus || market.umaResolutionStatus || null;
  const polyOutcome = officialPolymarketOutcome({
    closed: closed || resolutionStatus === "resolved",
    resolutionStatus,
    upPrice,
    downPrice,
  });
  return {
    slug,
    title: event.title || market.question,
    url: eventUrl(windowStart),
    windowStart,
    endDate: event.endDate || market.endDate,
    closed,
    active: Boolean(event.active),
    resolutionStatus,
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
    priceToBeat: num(event.eventMetadata?.priceToBeat),
    finalPrice: num(event.eventMetadata?.finalPrice),
    twapLookbackSeconds: num(market.cryptoMarketConfig?.twapLookbackSeconds) ?? 60,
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

export async function fetchPriceHistory(tokenId, { interval = "6h", bucketSeconds = 60, start = null, end = null } = {}) {
  if (!tokenId) return [];
  const params = new URLSearchParams({ token_id: String(tokenId) });
  if (start != null) params.set("start", String(Math.floor(start)));
  if (end != null) params.set("end", String(Math.floor(end)));
  if (start == null && end == null) {
    params.set("interval", interval);
    params.set("bucket_seconds", String(bucketSeconds));
  } else if (bucketSeconds) {
    params.set("bucket_seconds", String(bucketSeconds));
  }
  const data = await fetchJson(`https://data-api.polymarket.com/v2/prices-history?${params}`, { timeout: 12000 });
  return Array.isArray(data?.data) ? data.data : [];
}

export async function fetchPriceAsOf(tokenId, ts, { minTs = null } = {}) {
  if (!tokenId || !Number.isFinite(ts)) return null;
  const asOf = Math.floor(ts);
  const floor = minTs == null ? asOf - 20 : Math.max(Math.floor(minTs), asOf - 25);
  const data = await fetchJson(
    `https://data-api.polymarket.com/v2/prices-history?token_id=${encodeURIComponent(tokenId)}&start=${floor}&end=${asOf}&fidelity=1`,
    { timeout: 12000, retries: 2 }
  );
  let chosen = null;
  let chosenTs = -1;
  for (const row of Array.isArray(data?.data) ? data.data : []) {
    const candidate = num(row.price);
    const stamp = Number(row.timestamp);
    if (stamp >= floor && stamp <= asOf && candidate != null && candidate > 0.01 && candidate < 0.99 && stamp >= chosenTs) {
      chosen = candidate;
      chosenTs = stamp;
    }
  }
  return chosen;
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
  for (const fn of [coinbaseTicker, krakenTicker, bitstampTicker, binanceTicker]) {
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
    await new Promise((resolve) => setImmediate(resolve));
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

async function bitstampTicker() {
  const data = await fetchJson("https://www.bitstamp.net/api/v2/ticker/btcusd/");
  return {
    source: "bitstamp",
    price: num(data.last),
    bid: num(data.bid),
    ask: num(data.ask),
    time: data.timestamp ? new Date(Number(data.timestamp) * 1000).toISOString() : new Date().toISOString(),
  };
}

async function bitstampBook() {
  const data = await fetchJson("https://www.bitstamp.net/api/v2/order_book/btcusd/");
  return {
    source: "bitstamp",
    bids: sortBookSide(data.bids, "bid"),
    asks: sortBookSide(data.asks, "ask"),
  };
}

async function bitstampTrades() {
  const rows = await fetchJson("https://www.bitstamp.net/api/v2/transactions/btcusd/?time=minute");
  return {
    source: "bitstamp",
    trades: (rows || []).slice(0, 200).map((t) => ({
      price: num(t.price),
      size: num(t.amount),
      side: String(t.type) === "0" ? "buy" : "sell",
      time: new Date(Number(t.date) * 1000).toISOString(),
    })),
  };
}

async function venueSnapshot(name, tickerFn, bookFn, tradesFn) {
  const [ticker, book, trades] = await Promise.allSettled([tickerFn(), bookFn(), tradesFn()]);
  const tick = ticker.status === "fulfilled" ? ticker.value : null;
  const bk = book.status === "fulfilled" ? book.value : null;
  const tr = trades.status === "fulfilled" ? trades.value : null;
  if (!tick?.price && !bk?.bids?.length) return null;
  return {
    source: name,
    price: tick?.price ?? null,
    bid: tick?.bid ?? bk?.bids?.[0]?.price ?? null,
    ask: tick?.ask ?? bk?.asks?.[0]?.price ?? null,
    book: bk,
    trades: tr?.trades || [],
    imbalance: bookImbalance(bk, 10),
    flow: tradeFlow(tr?.trades || []),
  };
}

export async function fetchVenueTape() {
  const settled = await Promise.allSettled([
    venueSnapshot("coinbase", coinbaseTicker, coinbaseBook, coinbaseTrades),
    venueSnapshot("kraken", krakenTicker, krakenBook, krakenTrades),
    venueSnapshot("bitstamp", bitstampTicker, bitstampBook, bitstampTrades),
    venueSnapshot("binanceus", binanceTicker, binanceBook, binanceTrades),
  ]);
  const venues = settled.map((result) => (result.status === "fulfilled" ? result.value : null)).filter(Boolean);
  if (!venues.length) throw new Error("All spot venues failed");
  const prices = venues.map((v) => v.price).filter((p) => p > 0).sort((a, b) => a - b);
  const mid = Math.floor(prices.length / 2);
  const medianSpot = prices.length ? (prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2) : null;
  const fast = venues.filter((v) => v.source === "coinbase" || v.source === "binanceus").map((v) => v.price).filter((p) => p > 0);
  const fastAvg = fast.length ? fast.reduce((a, b) => a + b, 0) / fast.length : medianSpot;
  const leadLag = medianSpot && fastAvg ? (fastAvg - medianSpot) / medianSpot : 0;
  const primary = venues.find((v) => v.source === "coinbase") || venues[0];
  return {
    venues,
    medianSpot,
    leadLag,
    ticker: {
      source: venues.map((v) => v.source).join("+"),
      price: medianSpot ?? primary.price,
      bid: primary.bid,
      ask: primary.ask,
      time: new Date().toISOString(),
    },
    book: primary.book,
    trades: primary.trades,
    tradeSource: primary.source,
  };
}

export async function fetchWindowPath(windowStart) {
  const offsets = [30, 60, 90];
  let since = Math.floor(windowStart * 1e9);
  const best = { 30: null, 60: null, 90: null };
  for (let page = 0; page < 6; page++) {
    const data = await fetchJson(`https://api.kraken.com/0/public/Trades?pair=XBTUSD&since=${since}`, { timeout: 12000 });
    const rows = data.result?.XXBTZUSD || [];
    for (const row of rows) {
      const ts = Number(row[2]);
      const price = num(row[0]);
      if (price == null) continue;
      for (const offset of offsets) {
        const target = windowStart + offset;
        if (ts <= target && (!best[offset] || ts >= best[offset].ts)) best[offset] = { ts, price };
      }
    }
    const lastTs = rows.length ? Number(rows[rows.length - 1][2]) : 0;
    if (lastTs >= windowStart + 90) break;
    if (!data.result?.last || String(data.result.last) === String(since)) break;
    since = data.result.last;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!best[90] && !best[60] && !best[30]) return null;
  return {
    p30: best[30]?.price ?? null,
    p60: best[60]?.price ?? null,
    p90: best[90]?.price ?? null,
    source: "kraken-trade",
  };
}

export async function fetchSpotAt(unixSeconds) {
  let since = Math.floor((unixSeconds - 12) * 1e9);
  let best = null;
  for (let page = 0; page < 3; page++) {
    const data = await fetchJson(`https://api.kraken.com/0/public/Trades?pair=XBTUSD&since=${since}`, { timeout: 12000 });
    const rows = data.result?.XXBTZUSD || [];
    for (const row of rows) {
      const ts = Number(row[2]);
      const price = num(row[0]);
      if (price != null && ts <= unixSeconds && (!best || ts >= best.ts)) best = { ts, price };
    }
    const lastTs = rows.length ? Number(rows[rows.length - 1][2]) : 0;
    if (best && lastTs >= unixSeconds) break;
    if (!data.result?.last || data.result.last === since) break;
    since = data.result.last;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (!best) return null;
  return { price: best.price, ts: best.ts, source: "kraken-trade" };
}

async function bitstampCandlesRange(startSec, endSec) {
  const out = [];
  for (let cursor = startSec; cursor < endSec; cursor += 60 * 1000) {
    const url = `https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=60&limit=1000&start=${cursor}`;
    const data = await fetchJson(url, { timeout: 12000 });
    const rows = data?.data?.ohlc || [];
    for (const row of rows) {
      const t = Number(row.timestamp);
      if (t >= startSec && t < endSec) {
        out.push({ t, o: num(row.open), h: num(row.high), l: num(row.low), c: num(row.close), v: num(row.volume) || 0 });
      }
    }
    if (!rows.length) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const map = new Map();
  for (const candle of out) if (candle.c > 0) map.set(candle.t, candle);
  return [...map.values()].sort((a, b) => a.t - b.t);
}

async function binanceCandlesRange(startSec, endSec) {
  const out = [];
  for (let cursor = startSec; cursor < endSec; cursor += 60 * 1000) {
    const url = `https://api.binance.us/api/v3/klines?symbol=BTCUSD&interval=1m&startTime=${cursor * 1000}&endTime=${endSec * 1000}&limit=1000`;
    const rows = await fetchJson(url, { timeout: 12000 });
    out.push(...normalizeBinanceCandles(rows));
    if (!rows?.length) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const map = new Map();
  for (const candle of out) map.set(candle.t, candle);
  return [...map.values()].sort((a, b) => a.t - b.t);
}

export async function fetchVenueCandles({ lookbackSec = 7 * 86400 } = {}) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - lookbackSec;
  const venues = {};
  const errors = [];
  const jobs = [
    ["coinbase", () => coinbaseCandlesRange(60, start, end + 60)],
    ["bitstamp", () => bitstampCandlesRange(start, end + 60)],
    ["binanceus", () => binanceCandlesRange(start, end + 60)],
    ["kraken", async () => (await krakenCandles(1)).filter((candle) => candle.t >= start)],
  ];
  for (const [name, job] of jobs) {
    try {
      const candles = await job();
      if (candles?.length) venues[name] = candles;
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }
  if (!venues.coinbase && !venues.bitstamp && !venues.binanceus && !venues.kraken) {
    throw new Error(`All venue candles failed: ${errors.join(" | ")}`);
  }
  return { venues, errors, start, end };
}

export async function fetchKrakenMarks(windowStart, offsets = [30, 45, 60, 75, 90]) {
  const maxOffset = Math.max(...offsets);
  let since = Math.floor((windowStart - 75) * 1e9);
  const best = Object.fromEntries(offsets.map((offset) => [offset, null]));
  const trades = [];
  for (let page = 0; page < 8; page++) {
    const data = await fetchJson(`https://api.kraken.com/0/public/Trades?pair=XBTUSD&since=${since}`, { timeout: 12000 });
    const rows = data.result?.XXBTZUSD || [];
    for (const row of rows) {
      const ts = Number(row[2]);
      const price = num(row[0]);
      if (price == null) continue;
      if (ts >= windowStart - 60 && ts <= windowStart + maxOffset) trades.push({ ts, price });
      for (const offset of offsets) {
        const target = windowStart + offset;
        if (ts <= target && (!best[offset] || ts >= best[offset].ts)) best[offset] = { ts, price };
      }
    }
    const lastTs = rows.length ? Number(rows[rows.length - 1][2]) : 0;
    if (lastTs >= windowStart + maxOffset) break;
    if (!data.result?.last || String(data.result.last) === String(since)) break;
    since = data.result.last;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return {
    marks: Object.fromEntries(offsets.map((offset) => [offset, best[offset]?.price ?? null])),
    trades,
    source: "kraken-trade",
  };
}

export function candleAt(candles, ts) {
  return candles.find((c) => c.t === ts) || null;
}

export function candlesUntil(candles, tsExclusive) {
  return candles.filter((c) => c.t < tsExclusive);
}

export function closedCandles(candles, asOf, barSec = 60) {
  return (candles || []).filter((c) => c.t + barSec <= asOf);
}
