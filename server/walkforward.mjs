import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { arbiterBot, runEnsemble } from "./bots.mjs";
import {
  closedCandles,
  fetchKrakenMarks,
  fetchPolymarketEvent,
  fetchPriceAsOf,
  fetchVenueCandles,
  slugFor,
  windowStartUnix,
} from "./feeds.mjs";
import { brier } from "./indicators.mjs";
import { ENTRY_SECONDS, policyGrid } from "./policy.mjs";
import { calibrateProb, compositeMinuteTwap, tradeTwap } from "./twap.mjs";
import { fitTemperature } from "./quant.mjs";
import { SPECIALIST_IDS } from "./quant.mjs";

const CACHE_PATH = path.resolve("data/sniper-cache.json");
const QUOTE_VERSION = "fidelity-1";
const HOURS = 168;

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    return null;
  }
}

let saveChain = Promise.resolve();

function saveCache(cache) {
  const snapshot = {
    ...cache,
    windows: Object.fromEntries(
      Object.entries(cache.windows || {}).map(([key, row]) => {
        const { krakenTrades, ...rest } = row;
        return [key, rest];
      })
    ),
  };
  saveChain = saveChain.then(async () => {
    await fsp.mkdir(path.dirname(CACHE_PATH), { recursive: true });
    await fsp.writeFile(CACHE_PATH, JSON.stringify(snapshot));
  }).catch(() => {});
  return saveChain;
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function compositeClose(venues, ts) {
  const prices = [];
  for (const candles of Object.values(venues)) {
    const candle = candles.find((row) => row.t === ts);
    if (candle?.c > 0) prices.push(candle.c);
  }
  if (!prices.length) return null;
  prices.sort((a, b) => a - b);
  const mid = Math.floor(prices.length / 2);
  return prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
}

function lastClosedComposite(venues, asOf) {
  let bestTs = null;
  for (const candles of Object.values(venues || {})) {
    for (const candle of candles || []) {
      if (candle.t + 60 <= asOf && (bestTs == null || candle.t > bestTs)) bestTs = candle.t;
    }
  }
  return bestTs == null ? null : compositeClose(venues, bestTs);
}

function strikeFor(window, venues) {
  if (window.priceToBeat > 0) {
    return { price: window.priceToBeat, source: "polymarket-chainlink-twap", venues: 1 };
  }
  const composite = compositeMinuteTwap(venues, window.windowStart);
  const kraken = tradeTwap(window.krakenTrades, window.windowStart - 60, window.windowStart);
  const prices = [composite.price, kraken].filter((value) => value > 0);
  if (!prices.length) return { price: window.open ?? null, source: "fallback-open", venues: 0 };
  prices.sort((a, b) => a - b);
  const mid = Math.floor(prices.length / 2);
  const price = prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2;
  return { price, source: kraken ? "composite-twap" : composite.source, venues: composite.venues + (kraken ? 1 : 0) };
}

function hasEarlyQuotes(row) {
  if (!row?.fetched) return false;
  if (!row.outcome) return true;
  return row.quoteVersion === QUOTE_VERSION && ENTRY_SECONDS.every((offset) => row.prices && Object.hasOwn(row.prices, String(offset)));
}

async function ensureDataset(onProgress) {
  const end = windowStartUnix() - 300;
  const start = end - HOURS * 3600;
  let cache = loadCache();
  if (!cache?.venues || !cache.windows) {
    onProgress?.(0.02, "Fetching 7-day multi-exchange candles");
    const candlePack = await fetchVenueCandles({ lookbackSec: HOURS * 3600 + 3 * 3600 });
    cache = {
      start: start - (start % 300),
      end,
      venues: candlePack.venues,
      candleErrors: candlePack.errors,
      windows: {},
    };
    await saveCache(cache);
  }
  const starts = [];
  for (let t = cache.start; t <= end; t += 300) starts.push(t);
  const missing = starts.filter((windowStart) => !cache.windows[windowStart]?.fetched || !hasEarlyQuotes(cache.windows[windowStart]));
  let done = starts.length - missing.length;
  await mapPool(missing, 5, async (windowStart) => {
    const prev = cache.windows[windowStart] || {};
    const row = { ...prev, windowStart, error: null };
    try {
      const event = await fetchPolymarketEvent(windowStart);
      row.outcome = event.polyOutcome;
      row.title = event.title;
      row.priceToBeat = event.priceToBeat;
      row.finalPrice = event.finalPrice;
      row.prices = {};
      if (event.upTokenId && row.outcome) {
        const priced = await Promise.all(
          ENTRY_SECONDS.map(async (offset) => {
            const [up, down] = await Promise.all([
              fetchPriceAsOf(event.upTokenId, windowStart + offset, { minTs: windowStart }),
              event.downTokenId ? fetchPriceAsOf(event.downTokenId, windowStart + offset, { minTs: windowStart }) : Promise.resolve(null),
            ]);
            return [offset, { up, down: down ?? (up != null ? 1 - up : null) }];
          })
        );
        row.prices = Object.fromEntries(priced);
        row.openUp = await fetchPriceAsOf(event.upTokenId, windowStart);
      }
      const marks = await fetchKrakenMarks(windowStart);
      row.marks = marks.marks;
      row.quoteVersion = QUOTE_VERSION;
    } catch (err) {
      row.error = err.message;
      row.outcome = row.outcome || prev.outcome;
      row.priceToBeat = row.priceToBeat || prev.priceToBeat;
      row.finalPrice = row.finalPrice || prev.finalPrice;
      row.prices = Object.keys(row.prices || {}).length ? row.prices : prev.prices;
      row.marks = row.marks || prev.marks;
      row.fetched = Boolean(prev.outcome) && ENTRY_SECONDS.every((offset) => row.prices && Object.hasOwn(row.prices, String(offset)));
    }
    if (!row.error) row.fetched = true;
    cache.windows[windowStart] = row;
    done += 1;
    if (done % 12 === 0) {
      saveCache(cache);
      onProgress?.(0.05 + 0.55 * (done / starts.length), `Fetching Polymarket windows ${done}/${starts.length}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  });
  await saveCache(cache);
  return cache;
}

function candlesFor(venues, asOf) {
  const primary = venues.coinbase || venues.bitstamp || venues.binanceus || venues.kraken || [];
  return closedCandles(primary, asOf, 60);
}

function snapshot(window, cache, offset, model) {
  const entryTs = window.windowStart + offset;
  const strike = window.strike;
    const spot = window.marks?.[offset] ?? lastClosedComposite(cache.venues, entryTs) ?? strike;
  const hist1 = candlesFor(cache.venues, entryTs);
  const hist5 = closedCandles(cache.venues.coinbase || hist1, window.windowStart, 300);
  const price = window.prices?.[offset] || {};
  const ctx = {
    windowStart: window.windowStart,
    spot,
    strike,
    elapsed: offset,
    secondsLeft: 300 - offset,
    candles1m: hist1.slice(-90),
    candles5m: hist5.slice(-36),
    book: null,
    trades: [],
    venues: [],
    leadLag: 0,
    polyUp: price.up ?? null,
    polyDown: price.down ?? null,
    polyUpOpen: window.openUp ?? null,
    clobSpread: 0.01,
    path: {
      p0: strike,
      p30: window.marks?.[30] ?? null,
      p60: window.marks?.[60] ?? null,
      p90: spot,
    },
    policy: model.policy,
    lossStreak: 0,
    drawdown: 0,
    marketClosed: false,
  };
  const ensemble = runEnsemble(ctx, model, model.thresholds.startingBankroll);
  return { ctx, ensemble, spot, price };
}

function sourceProb(snap, source) {
  if (!snap) return null;
  if (source === "mean") {
    const probs = snap.ensemble.specialists.map((bot) => bot.probability);
    return probs.reduce((sum, value) => sum + value, 0) / probs.length;
  }
  return snap.ensemble.specialists.find((bot) => bot.id === source)?.probability ?? null;
}

function fitTemp(rows, source) {
  const logits = [];
  const labels = [];
  for (const row of rows) {
    const p = sourceProb(row.snaps[90] || row.snaps[75] || row.snaps[60], source);
    if (p == null) continue;
    const clipped = Math.min(0.98, Math.max(0.02, p));
    logits.push(Math.log(clipped / (1 - clipped)));
    labels.push(row.outcome === "UP" ? 1 : 0);
  }
  return fitTemperature(logits, labels).temperature;
}

function scoreSource(rows, source, temperature) {
  let wins = 0;
  let scored = 0;
  let brierSum = 0;
  for (const row of rows) {
    const raw = sourceProb(row.snaps[90] || row.snaps[75] || row.snaps[60], source);
    if (raw == null) continue;
    const probability = calibrateProb(raw, temperature);
    scored += 1;
    if ((probability >= 0.5 ? "UP" : "DOWN") === row.outcome) wins += 1;
    brierSum += brier(probability, row.outcome === "UP");
  }
  return { scored, wins, accuracy: scored ? wins / scored : 0, brier: scored ? brierSum / scored : 1 };
}

function chooseProbSource(train, validation) {
  const sources = [...SPECIALIST_IDS, "mean"];
  const specialists = SPECIALIST_IDS.map((id) => scoreSource(validation, id, 1));
  const bestSpecialistAcc = Math.max(...specialists.map((row) => row.accuracy));
  const bestSpecialistBrier = Math.min(...specialists.map((row) => row.brier));
  let best = null;
  for (const source of sources) {
    const seeded = fitTemp(train, source);
    let temperature = seeded;
    let scored = scoreSource(validation, source, temperature);
    for (const candidate of [0.75, 0.9, 1, 1.15, 1.35, 1.6, seeded]) {
      const next = scoreSource(validation, source, candidate);
      const betterBrier = next.brier + 1e-12 < scored.brier;
      const keepsAccuracy = next.accuracy + 0.005 >= scored.accuracy;
      if (betterBrier && keepsAccuracy) {
        temperature = candidate;
        scored = next;
      }
    }
    const beats = scored.accuracy + 1e-12 >= bestSpecialistAcc && scored.brier <= bestSpecialistBrier + 1e-12;
    const rank = [beats ? 1 : 0, scored.accuracy, -scored.brier];
    if (
      !best ||
      rank[0] > best.rank[0] ||
      (rank[0] === best.rank[0] && rank[1] > best.rank[1]) ||
      (rank[0] === best.rank[0] && rank[1] === best.rank[1] && rank[2] > best.rank[2])
    ) {
      best = { source, temperature, scored, rank };
    }
  }
  return best;
}

function simulate(rows, policy, temperature, startingBankroll, probSource = "strike") {
  let bank = startingBankroll;
  let peak = bank;
  let maxDrawdown = 0;
  let lossStreak = 0;
  const out = [];
  for (const row of rows) {
    let chosen = null;
    const drawdown = (peak - bank) / startingBankroll;
    for (const offset of policy.entrySeconds || ENTRY_SECONDS) {
      const snap = row.snaps[offset];
      if (!snap) continue;
      const probability = calibrateProb(sourceProb(snap, probSource) ?? 0.5, temperature);
      const ctx = {
        ...snap.ctx,
        policy,
        lossStreak,
        drawdown,
      };
      const arbiter = arbiterBot(
        ctx,
        snap.ensemble.specialists,
        row.modelBase.weights,
        { ...row.modelBase.thresholds, policy, kellyFraction: policy.kellyFraction, maxStakePct: policy.maxStakePct },
        bank,
        { temperature, probSource }
      );
      const ensemble = { specialists: snap.ensemble.specialists, arbiter, votes: [...snap.ensemble.specialists, arbiter] };
      if (ensemble.arbiter.call === "UP" || ensemble.arbiter.call === "DOWN") {
        chosen = { offset, ensemble, probability };
        break;
      }
      chosen = { offset, ensemble, probability, passed: true };
    }
    const arb = chosen?.ensemble.arbiter;
    const traded = arb?.call === "UP" || arb?.call === "DOWN";
    const stake = traded ? arb.stake : 0;
    const shares = traded ? arb.shares : 0;
    const pnl = traded ? (arb.call === row.outcome ? shares - stake : -stake) : 0;
    if (traded) {
      bank += pnl;
      lossStreak = arb.call === row.outcome ? 0 : lossStreak + 1;
      peak = Math.max(peak, bank);
      maxDrawdown = Math.max(maxDrawdown, peak > 0 ? (peak - bank) / startingBankroll : 0);
    }
    out.push({
      windowStart: row.windowStart,
      title: row.title,
      open: row.strike,
      close: row.close,
      outcome: row.outcome,
      outcomeSource: "polymarket_official",
      resolutionSource: "polymarket_official",
      spotOutcome: row.spotOutcome,
      polyOutcome: row.outcome,
      call: traded ? arb.call : arb?.call === "SKIP" ? "SKIP" : "PASS",
      skipReason: traded ? null : arb?.skipReason || "coin flip protected",
      confidence: arb?.confidence ?? 0.5,
      edge: traded ? arb.edge : null,
      modelProb: chosen?.probability ?? 0.5,
      stake,
      shares,
      entryPrice: traded ? arb.entryPrice : null,
      entryUp: chosen?.ensemble ? row.prices?.[chosen.offset]?.up ?? null : null,
      entryDown: chosen?.ensemble ? row.prices?.[chosen.offset]?.down ?? null : null,
      convictionTier: traded ? arb.convictionTier : null,
      entrySeconds: chosen?.offset ?? null,
      pnl,
      votes: chosen?.ensemble.votes || [],
      rationale: arb?.rationale || "PASSED — COIN FLIP PROTECTED.",
      features: arb?.features,
      botProbs: arb?.botProbs,
    });
  }
  return { rows: out, bank, maxDrawdown };
}

function metrics(rows, startingBankroll) {
  const traded = rows.filter((row) => row.call === "UP" || row.call === "DOWN");
  const wins = traded.filter((row) => row.call === row.outcome);
  const losses = traded.filter((row) => row.call !== row.outcome);
  const pnl = traded.reduce((sum, row) => sum + row.pnl, 0);
  const grossWin = wins.reduce((sum, row) => sum + Math.max(0, row.pnl), 0);
  const grossLoss = Math.abs(losses.reduce((sum, row) => sum + Math.min(0, row.pnl), 0));
  let bank = startingBankroll;
  let peak = bank;
  let maxDrawdown = 0;
  for (const row of rows) {
    bank += row.pnl || 0;
    peak = Math.max(peak, bank);
    maxDrawdown = Math.max(maxDrawdown, (peak - bank) / startingBankroll);
  }
  const brierSum = rows.reduce((sum, row) => sum + brier(row.modelProb ?? 0.5, row.outcome === "UP"), 0);
  const aTier = traded.filter((row) => row.convictionTier === "A");
  return {
    windows: rows.length,
    traded: traded.length,
    passed: rows.length - traded.length,
    wins: wins.length,
    losses: losses.length,
    accuracy: traded.length ? wins.length / traded.length : null,
    aTierTraded: aTier.length,
    aTierWins: aTier.filter((row) => row.call === row.outcome).length,
    aTierAccuracy: aTier.length ? aTier.filter((row) => row.call === row.outcome).length / aTier.length : null,
    brier: rows.length ? brierSum / rows.length : null,
    avgEntry: traded.length ? traded.reduce((sum, row) => sum + (row.entryPrice || 0), 0) / traded.length : null,
    avgWinRoi: wins.length ? wins.reduce((sum, row) => sum + (1 - row.entryPrice) / Math.max(row.entryPrice, 0.01), 0) / wins.length : null,
    pnl,
    profitFactor: grossLoss ? grossWin / grossLoss : grossWin ? 99 : null,
    maxDrawdown,
    skipped: rows.filter((row) => row.call === "SKIP").length,
  };
}

function botMetrics(rows, temperature, probSource = "strike") {
  const out = {};
  for (const id of [...SPECIALIST_IDS, "arbiter"]) {
    let wins = 0;
    let scored = 0;
    let brierSum = 0;
    for (const row of rows) {
      const snap = row.snaps[90] || row.snaps[75] || row.snaps[60];
      if (!snap) continue;
      const raw = id === "arbiter"
        ? calibrateProb(sourceProb(snap, probSource) ?? 0.5, temperature)
        : snap.ensemble.specialists.find((bot) => bot.id === id)?.probability;
      if (raw == null) continue;
      const call = raw >= 0.5 ? "UP" : "DOWN";
      scored += 1;
      if (call === row.outcome) wins += 1;
      brierSum += brier(raw, row.outcome === "UP");
    }
    out[id] = { scored, wins, accuracy: scored ? wins / scored : null, brier: scored ? brierSum / scored : null };
  }
  return out;
}

function policyScore(sim, startingBankroll) {
  const m = metrics(sim.rows, startingBankroll);
  const meets =
    (m.accuracy ?? 0) >= 0.75 &&
    m.traded >= 25 &&
    m.pnl > 0 &&
    (m.profitFactor ?? 0) >= 1.4 &&
    m.maxDrawdown <= 0.05;
  return { metrics: m, meets };
}

export async function runSniperWalkForward({ onProgress, modelBase }) {
  const cache = await ensureDataset(onProgress);
  onProgress?.(0.64, "Building TWAP strikes and sniper snapshots");
  const prepared = [];
  for (const windowStart of Object.keys(cache.windows).map(Number).sort((a, b) => a - b)) {
    const raw = cache.windows[windowStart];
    if (!raw?.outcome) continue;
    const strike = strikeFor(raw, cache.venues);
    if (!(strike.price > 0)) continue;
    const closeCandle = (cache.venues.coinbase || []).find((candle) => candle.t === windowStart + 240);
    const window = {
      ...raw,
      strike: strike.price,
      strikeSource: strike.source,
      close: closeCandle?.c ?? null,
      spotOutcome: closeCandle?.c != null && strike.price != null ? (closeCandle.c >= strike.price ? "UP" : "DOWN") : null,
      modelBase,
      snaps: {},
    };
    for (const offset of ENTRY_SECONDS) {
      if (window.prices?.[offset]?.up == null) continue;
      window.snaps[offset] = snapshot(window, cache, offset, { ...modelBase, policy: modelBase.policy, meta: { temperature: 1 } });
    }
    if (Object.keys(window.snaps).length) prepared.push(window);
    if (prepared.length % 8 === 0) await new Promise((resolve) => setImmediate(resolve));
  }

  const n = prepared.length;
  const trainEnd = Math.floor(n * 0.6);
  const valEnd = Math.floor(n * 0.8);
  const train = prepared.slice(0, trainEnd);
  const validation = prepared.slice(trainEnd, valEnd);
  const test = prepared.slice(valEnd);
  onProgress?.(0.78, "Fitting calibration on train and tuning gates on validation");
  const chosenSource = chooseProbSource(train, validation);
  const temperature = chosenSource.temperature;
  const probSource = chosenSource.source;
  const startingBankroll = modelBase.thresholds.startingBankroll || 10000;

  let best = null;
  for (const policy of policyGrid()) {
    const sim = simulate(validation, policy, temperature, startingBankroll, probSource);
    await new Promise((resolve) => setImmediate(resolve));
    const scored = policyScore(sim, startingBankroll);
    const adequate = scored.metrics.traded >= 25;
    const rank = [
      scored.meets ? 1 : 0,
      adequate && scored.metrics.pnl > 0 && (scored.metrics.profitFactor ?? 0) >= 1.4 && scored.metrics.maxDrawdown <= 0.05 ? 1 : 0,
      adequate ? scored.metrics.accuracy ?? 0 : -1,
      scored.metrics.avgWinRoi ?? 0,
      scored.metrics.profitFactor ?? 0,
      scored.metrics.traded,
      -scored.metrics.maxDrawdown,
    ];
    const better = !best || rank.some((value, index) => value > best.rank[index] && rank.slice(0, index).every((item, itemIndex) => item === best.rank[itemIndex]));
    if (better) best = { policy, rank, validation: scored.metrics };
  }

  const trainSim = simulate(train, best.policy, temperature, startingBankroll, probSource);
  const valSim = simulate(validation, best.policy, temperature, startingBankroll, probSource);
  const testSim = simulate(test, best.policy, temperature, startingBankroll, probSource);
  const testBots = botMetrics(test, temperature, probSource);
  const arbiterBeatsSpecialists = SPECIALIST_IDS.every(
    (id) =>
      (testBots.arbiter?.accuracy ?? 0) + 1e-12 >= (testBots[id]?.accuracy ?? 1) &&
      (testBots.arbiter?.brier ?? 1) <= (testBots[id]?.brier ?? 0) + 1e-12
  );

  onProgress?.(0.92, "Scoring untouched test split");
  return {
    temperature,
    probSource,
    policy: best.policy,
    rows: [...trainSim.rows, ...valSim.rows, ...testSim.rows],
    summary: {
      hours: HOURS,
      windows: prepared.length,
      officialOutcomes: prepared.length,
      pricedWindows: prepared.length,
      split: "chronological 60/20/20 train/validation/untouched test",
      lookahead: "strike is Polymarket priceToBeat when posted, otherwise the 60s composite TWAP; entry prices are Polymarket CLOB prints at 30/45/60/75/90 seconds and never later; policy is chosen on validation only; the test split is scored once",
      officialStrikes: prepared.filter((row) => row.strikeSource === "polymarket-chainlink-twap").length,
      temperature,
      policy: best.policy,
      train: metrics(trainSim.rows, startingBankroll),
      validation: metrics(valSim.rows, startingBankroll),
      test: metrics(testSim.rows, startingBankroll),
      testBots,
      validationBots: botMetrics(validation, temperature, probSource),
      probSource,
      arbiterBeatsSpecialists,
      candleSource: Object.keys(cache.venues).join("+"),
      candleErrors: cache.candleErrors || [],
    },
  };
}
