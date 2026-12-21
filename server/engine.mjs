import {
  DEFAULT_THRESHOLDS,
  DEFAULT_WEIGHTS,
  allResolved,
  clearMode,
  getBotStats,
  getMeta,
  getSetting,
  getWindow,
  decorateResolution,
  gradeLabel,
  insertEquity,
  insertTuning,
  listEquity,
  listTuning,
  listWindows,
  loadModel,
  recordBotResult,
  resetBotStats,
  saveModel,
  setMeta,
  setSetting,
  upsertWindow,
} from "./db.mjs";
import {
  candleAt,
  closedCandles,
  eventUrl,
  fetchCandles,
  fetchClobBook,
  fetchClobMidpoint,
  fetchPolymarketEvent,
  fetchPriceAsOf,
  fetchSpotAt,
  fetchWindowPath,
  fetchSpotBook,
  fetchTicker,
  fetchTrades,
  fetchVenueTape,
  slugFor,
  windowStartUnix,
} from "./feeds.mjs";
import { brier } from "./indicators.mjs";
import { arbiterBot, runEnsemble } from "./bots.mjs";
import { SPECIALIST_IDS, featureVector, predictMeta, skillWeights, trainMetaModel } from "./quant.mjs";

const state = {
  startedAt: Date.now(),
  live: null,
  feedErrors: [],
  lastTickAt: null,
  backtest: {
    running: false,
    progress: 0,
    message: "Idle",
    error: null,
  },
  tuning: {
    running: false,
    message: "Idle",
  },
  paperLocked: true,
};

let model = loadModel();
let bankroll = Number(getSetting("bankroll", model.thresholds.startingBankroll));
export const LOCK_AT_SECONDS = 90;
let loopTimer = null;
let ticking = false;
const pathSamples = new Map();
const OFFICIAL_WAIT_SEC = 480;
const BACKTEST_RULES = "six-bot-strike-stack-72h-asof-residual-loo";

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function applySettingsToModel() {
  const maxStakePct = Number(getSetting("maxStakePct", model.thresholds.maxStakePct));
  const kellyFraction = Number(getSetting("kellyFraction", model.thresholds.kellyFraction));
  const startingBankroll = Number(getSetting("startingBankroll", model.thresholds.startingBankroll));
  model.thresholds.entrySeconds = LOCK_AT_SECONDS;
  model.thresholds.maxStakePct = maxStakePct;
  model.thresholds.kellyFraction = kellyFraction;
  model.thresholds.startingBankroll = startingBankroll;
}

function spotOutcome(open, close) {
  if (open == null || close == null) return null;
  return close >= open ? "UP" : "DOWN";
}

function paperPnl(call, outcome, stake, shares) {
  if (call === "SKIP" || !stake) return 0;
  if (call === outcome) return shares * 1 - stake;
  return -stake;
}

async function safe(label, fn) {
  try {
    return await fn();
  } catch (err) {
    state.feedErrors = [`${label}: ${err.message}`, ...state.feedErrors].slice(0, 8);
    return null;
  }
}

function rememberPath(windowStart, elapsed, spot, strike, candles) {
  const sample = pathSamples.get(windowStart) || { p0: strike ?? null, p30: null, p60: null, p90: null };
  if (sample.p0 == null && strike != null) sample.p0 = strike;
  if (elapsed >= 30 && sample.p30 == null && spot != null) sample.p30 = spot;
  const first = candles ? candleAt(candles, windowStart) : null;
  if (elapsed >= 60 && first?.c != null) sample.p60 = first.c;
  else if (elapsed >= 60 && sample.p60 == null && spot != null) sample.p60 = spot;
  if (elapsed >= 90 && spot != null) sample.p90 = spot;
  pathSamples.set(windowStart, sample);
  if (pathSamples.size > 8) {
    const oldest = [...pathSamples.keys()].sort((a, b) => a - b)[0];
    pathSamples.delete(oldest);
  }
  return sample;
}

async function refreshLiveMarket() {
  const windowStart = windowStartUnix();
  const secondsLeft = windowStart + 300 - nowSec();
  const [tape, candles1m, candles5m, event] = await Promise.all([
    safe("venues", fetchVenueTape),
    safe("candles1m", () => fetchCandles({ granularity: 60, lookbackSec: 6 * 3600 })),
    safe("candles5m", () => fetchCandles({ granularity: 300, lookbackSec: 24 * 3600 })),
    safe("polymarket", () => fetchPolymarketEvent(windowStart)),
  ]);
  const ticker = tape?.ticker || (await safe("ticker", fetchTicker));
  const book = tape?.book || (await safe("book", fetchSpotBook));
  const trades = tape ? { source: tape.tradeSource, trades: tape.trades } : await safe("trades", fetchTrades);

  let upMid = event?.upPrice ?? null;
  let downMid = event?.downPrice ?? null;
  let clobSpread = event?.spread ?? null;
  let upBook = null;
  let downBook = null;
  if (event?.upTokenId) {
    const [mid, bookUp, bookDown] = await Promise.all([
      safe("clob-mid", () => fetchClobMidpoint(event.upTokenId)),
      safe("clob-book", () => fetchClobBook(event.upTokenId)),
      event.downTokenId ? safe("clob-book-down", () => fetchClobBook(event.downTokenId)) : Promise.resolve(null),
    ]);
    if (mid != null) upMid = mid;
    if (bookUp?.mid != null) upMid = bookUp.mid;
    if (bookUp?.spread != null) clobSpread = bookUp.spread;
    upBook = bookUp;
    downBook = bookDown;
    if (bookDown?.mid != null) downMid = bookDown.mid;
    else if (upMid != null) downMid = 1 - upMid;
  }

  const existing = getWindow("live", windowStart);
  let btcOpen = existing?.btc_open ?? null;
  let btcOpenSource = existing?.btc_open_source ?? null;
  const candleOpen = candles1m?.candles ? candleAt(candles1m.candles, windowStart) : null;
  if (btcOpen == null && candleOpen) {
    btcOpen = candleOpen.o;
    btcOpenSource = `${candles1m.source}-1m-open`;
  }
  if (btcOpen == null && ticker?.price && nowSec() - windowStart <= 8) {
    btcOpen = ticker.price;
    btcOpenSource = `${ticker.source}-ticker`;
  }

  const c1 = candles1m?.candles || [];
  const spot = tape?.medianSpot ?? ticker?.price ?? null;
  const elapsedNow = nowSec() - windowStart;
  const path = rememberPath(windowStart, elapsedNow, spot, btcOpen, c1);
  const ctx = {
    windowStart,
    spot,
    strike: btcOpen,
    secondsLeft,
    candles1m: c1,
    candles5m: candles5m?.candles || [],
    book,
    trades: trades?.trades || [],
    tradeSource: trades?.source || null,
    venues: tape?.venues || [],
    leadLag: tape?.leadLag ?? 0,
    polyUp: upMid,
    polyDown: downMid,
    polyUpOpen: existing?.poly_up ?? event?.upPrice ?? null,
    upBook,
    downBook,
    clobSpread,
    path,
    marketClosed: Boolean(event?.closed),
  };
  const ensemble = runEnsemble(ctx, model, bankroll);

  state.live = {
    windowStart,
    windowEnd: windowStart + 300,
    secondsLeft,
    slug: slugFor(windowStart),
    url: eventUrl(windowStart),
    title: event?.title || `Bitcoin Up or Down · ${slugFor(windowStart)}`,
    ticker,
    candleSource: candles1m?.source || null,
    bookSource: book?.source || null,
    tradeSource: trades?.source || null,
    btcOpen,
    btcOpenSource,
    btcPrice: spot,
    delta: spot != null && btcOpen != null ? spot - btcOpen : null,
    deltaPct: spot != null && btcOpen ? (spot - btcOpen) / btcOpen : null,
    venues: (tape?.venues || []).map((v) => ({ source: v.source, price: v.price, imbalance: v.imbalance })),
    leadLag: tape?.leadLag ?? null,
    poly: event
      ? {
          up: upMid,
          down: downMid,
          gammaUp: event.upPrice,
          gammaDown: event.downPrice,
          spread: clobSpread,
          liquidity: event.liquidity,
          volume: event.volume,
          closed: event.closed,
          upTokenId: event.upTokenId,
          downTokenId: event.downTokenId,
          bestBid: upBook?.bestBid ?? event.bestBid,
          bestAsk: upBook?.bestAsk ?? event.bestAsk,
        }
      : null,
    candles1m: c1.slice(-90),
    candles5m: (candles5m?.candles || []).slice(-48),
    ensemble,
    elapsed: nowSec() - windowStart,
    lockAtSeconds: LOCK_AT_SECONDS,
    prediction: existing
      ? {
          status: existing.status,
          ensemble_call: existing.ensemble_call,
          skip_reason: existing.skip_reason,
          confidence: existing.confidence,
          edge: existing.edge,
          stake: existing.stake,
          entry_price: existing.entry_price,
          locked_at: existing.locked_at,
          rationale: existing.rationale,
          votes: existing.votes_json ? JSON.parse(existing.votes_json) : [],
        }
      : null,
  };

  if (!existing) {
    upsertWindow({
      mode: "live",
      window_start: windowStart,
      slug: slugFor(windowStart),
      title: state.live.title,
      polymarket_url: state.live.url,
      status: "watching",
      btc_open: btcOpen,
      btc_open_source: btcOpenSource,
      poly_up: upMid,
      poly_down: downMid,
      created_at: Date.now(),
    });
  } else if (existing.btc_open == null && btcOpen != null) {
    upsertWindow({ ...existing, btc_open: btcOpen, btc_open_source: btcOpenSource, title: state.live.title });
  }

  return state.live;
}

async function lockPrediction(live) {
  const row = getWindow("live", live.windowStart);
  if (!row || row.locked_at || row.status === "locked" || row.status === "resolved" || row.status === "skipped") return;
  if (live.windowStart !== windowStartUnix()) return;
  const elapsed = nowSec() - live.windowStart;
  if (elapsed < LOCK_AT_SECONDS) return;
  const arb = live.ensemble?.arbiter;
  if (!arb) return;
  if (elapsed >= 300) return;
  const call = arb.call;
  const skipReason = arb.skipReason;
  upsertWindow({
    ...row,
    status: call === "SKIP" ? "skipped" : "locked",
    btc_open: live.btcOpen ?? row.btc_open,
    btc_open_source: live.btcOpenSource ?? row.btc_open_source,
    poly_up: live.poly?.up ?? row.poly_up,
    poly_down: live.poly?.down ?? row.poly_down,
    entry_up: call === "SKIP" ? null : live.poly?.up ?? null,
    entry_down: call === "SKIP" ? null : live.poly?.down ?? null,
    ensemble_call: call,
    skip_reason: skipReason,
    confidence: arb.confidence,
    edge: call === "SKIP" ? null : arb.edge,
    model_prob: arb.modelProb,
    stake: call === "SKIP" ? 0 : arb.stake,
    entry_price: call === "SKIP" ? null : arb.entryPrice,
    shares: call === "SKIP" ? 0 : arb.shares,
    generation: model.generation,
    votes_json: JSON.stringify(live.ensemble.votes),
    rationale: arb.rationale,
    conviction_tier: arb.convictionTier || arb.keyMetrics?.convictionTier || null,
    resolution_source: "pending",
    locked_at: Date.now(),
    title: live.title,
    polymarket_url: live.url,
  });
  const locked = getWindow("live", live.windowStart);
  if (state.live?.windowStart === live.windowStart && locked) {
    state.live.prediction = {
      status: locked.status,
      ensemble_call: locked.ensemble_call,
      skip_reason: locked.skip_reason,
      confidence: locked.confidence,
      edge: locked.edge,
      stake: locked.stake,
      entry_price: locked.entry_price,
      locked_at: locked.locked_at,
      rationale: locked.rationale,
      votes: locked.votes_json ? JSON.parse(locked.votes_json) : [],
    };
  }
}

async function resolveWindow(windowStart) {
  const row = getWindow("live", windowStart);
  if (!row || row.status === "resolved") return row;
  const candles = await safe("resolve-candles", () => fetchCandles({ granularity: 60, lookbackSec: 2 * 3600 }));
  const ticker = await safe("resolve-ticker", fetchTicker);
  const openCandle = candles?.candles ? candleAt(candles.candles, windowStart) : null;
  const closeCandle = candles?.candles ? candleAt(candles.candles, windowStart + 240) : null;
  const btcOpen = row.btc_open ?? openCandle?.o ?? null;
  const btcClose = closeCandle?.c ?? ticker?.price ?? null;
  const closeSource = closeCandle ? `${candles.source}-1m-close` : ticker ? `${ticker.source}-ticker` : null;
  const spot = spotOutcome(btcOpen, btcClose);

  let event = await safe("resolve-poly", () => fetchPolymarketEvent(windowStart));
  let polyOutcome = event?.polyOutcome ?? null;
  const age = nowSec() - (windowStart + 300);
  if (!polyOutcome && age < OFFICIAL_WAIT_SEC) {
    return row;
  }

  const outcome = polyOutcome || spot;
  const resolutionSource = polyOutcome ? "polymarket_official" : spot ? "chainlink_spot_fallback" : "pending";
  const outcomeSource = resolutionSource;
  if (!outcome) return row;

  const call = row.ensemble_call || "SKIP";
  const pnl = paperPnl(call, outcome, row.stake || 0, row.shares || 0);
  const isCorrect = call === "SKIP" ? null : call === outcome ? 1 : 0;
  if (call !== "SKIP" && row.status === "locked") {
    bankroll += pnl;
    setSetting("bankroll", bankroll.toFixed(4));
    insertEquity("live", bankroll, bankroll - model.thresholds.startingBankroll);
  }

  const votes = row.votes_json ? JSON.parse(row.votes_json) : [];
  for (const vote of votes) {
    const mapped = vote.id === "arbiter" ? (vote.call === "SKIP" ? "SKIP" : vote.call) : vote.vote;
    recordBotResult("live", vote.id, mapped, outcome, vote.probability);
  }

  const updated = upsertWindow({
    ...row,
    status: "resolved",
    btc_open: btcOpen,
    btc_close: btcClose,
    btc_close_source: closeSource,
    spot_outcome: spot,
    poly_outcome: polyOutcome,
    outcome,
    actual_outcome: outcome,
    is_correct: isCorrect,
    outcome_source: outcomeSource,
    resolution_source: resolutionSource,
    outcomes_agree: spot && polyOutcome ? (spot === polyOutcome ? 1 : 0) : null,
    poly_up: event?.upPrice ?? row.poly_up,
    poly_down: event?.downPrice ?? row.poly_down,
    ensemble_call: call,
    pnl,
    bankroll_after: bankroll,
    resolved_at: Date.now(),
  });

  const liveStats = computeModeStats("live");
  if (liveStats.resolvedBets >= 8 && liveStats.resolvedBets % 4 === 0) {
    await runAutoTune("live-online");
  }
  return updated;
}

export function computeModeStats(mode) {
  const rows = allResolved(mode);
  const outcomeOf = (r) => r.actual_outcome || r.outcome;
  const traded = rows.filter((r) => r.ensemble_call === "UP" || r.ensemble_call === "DOWN");
  const wins = traded.filter((r) => r.ensemble_call === outcomeOf(r));
  const losses = traded.filter((r) => r.ensemble_call !== outcomeOf(r));
  const aTier = traded.filter((r) => r.conviction_tier === "A");
  const aWins = aTier.filter((r) => r.ensemble_call === outcomeOf(r));
  const brierSum = traded.reduce((sum, r) => {
    const p = r.ensemble_call === "DOWN" ? 1 - (r.model_prob ?? 0.5) : r.model_prob ?? 0.5;
    const upProb = r.model_prob ?? 0.5;
    return sum + brier(upProb, outcomeOf(r) === "UP");
  }, 0);
  const skips = rows.filter((r) => r.ensemble_call === "SKIP" || r.status === "skipped");
  const pnl = traded.reduce((a, r) => a + (r.pnl || 0), 0);
  const grossWin = wins.reduce((a, r) => a + Math.max(0, r.pnl || 0), 0);
  const grossLoss = Math.abs(losses.reduce((a, r) => a + Math.min(0, r.pnl || 0), 0));
  let streak = 0;
  for (let i = traded.length - 1; i >= 0; i--) {
    if (traded[i].ensemble_call === outcomeOf(traded[i])) streak += 1;
    else break;
  }
  const recent = traded.slice(-30);
  const recentWins = recent.filter((r) => r.ensemble_call === outcomeOf(r)).length;
  const accuracy = traded.length ? wins.length / traded.length : null;
  const rollingAccuracy = recent.length ? recentWins / recent.length : null;
  const start = Number(getSetting("startingBankroll", 10000));
  return {
    windows: rows.length,
    traded: traded.length,
    skipped: skips.length,
    wins: wins.length,
    losses: losses.length,
    accuracy,
    rollingAccuracy,
    rollingSample: recent.length,
    pnl,
    brier: traded.length ? brierSum / traded.length : null,
    aTierTraded: aTier.length,
    aTierWins: aWins.length,
    aTierAccuracy: aTier.length ? aWins.length / aTier.length : null,
    profitFactor: grossLoss ? grossWin / grossLoss : grossWin ? 99 : null,
    winStreak: streak,
    selectivity: rows.length ? traded.length / rows.length : null,
    bankroll: mode === "live" ? bankroll : start + pnl,
    startingBankroll: start,
  };
}

function graduation() {
  const stats = computeModeStats("live");
  const bets = stats.traded;
  const sampleReady = bets >= 30;
  const accReady = (stats.rollingAccuracy ?? 0) >= 0.75 && stats.rollingSample >= 30;
  const acc = stats.rollingSample >= 5 ? stats.rollingAccuracy ?? 0 : 0;
  const progress = Math.min(1, bets / 30) * 0.7 + Math.min(1, acc / 0.75) * 0.3;
  return {
    paperLocked: true,
    graduated: sampleReady && accReady,
    resolvedBets: bets,
    requiredBets: 30,
    rollingAccuracy: stats.rollingAccuracy,
    target: 0.75,
    progress,
    label: sampleReady && accReady ? "Gate met · still paper only" : "Paper Mode locked",
  };
}

export async function runAutoTune(reason = "manual") {
  if (state.tuning.running) return { ok: false, message: "Tuner already running" };
  state.tuning.running = true;
  state.tuning.message = "Updating ensemble weights";
  try {
    applySettingsToModel();
    const before = snapshotModel();
    const liveStats = getBotStats("live");
    const backStats = getBotStats("backtest");
    const beforeMetrics = evaluateStored("backtest", model) || evaluateStored("live", model);
    const skills = {};
    let changed = false;
    for (const id of SPECIALIST_IDS) {
      const live = liveStats.find((s) => s.bot_id === id);
      const back = backStats.find((s) => s.bot_id === id);
      const scored = (back?.scored || 0) || (live?.scored || 0);
      const source = back?.scored ? back : live;
      if (model.meta?.skills && Number.isFinite(model.meta.skills[id])) {
        skills[id] = model.meta.skills[id];
        changed = true;
        continue;
      }
      if (!scored || !source) {
        skills[id] = 0;
        continue;
      }
      const brierAvg = source.brier_sum / source.scored;
      skills[id] = Math.max(0, 1 - brierAvg / 0.25);
      changed = true;
    }
    const nextWeights = skillWeights(skills);

    const nextThresholds = { ...model.thresholds, entrySeconds: LOCK_AT_SECONDS };
    const live = computeModeStats("live");
    const focus = live.traded >= 12 ? live : computeModeStats("backtest");
    if (focus.pnl != null && focus.traded >= 12) {
      const nextMax = focus.pnl < 0 ? (nextThresholds.maxStakePct || 0.02) * 0.9 : (nextThresholds.maxStakePct || 0.02) * 1.05;
      nextThresholds.maxStakePct = Math.max(0.008, Math.min(0.04, nextMax));
      nextThresholds.minStakePct = Math.max(
        0.002,
        Math.min(nextThresholds.maxStakePct * 0.4, nextThresholds.minStakePct || 0.004)
      );
    }

    model = {
      generation: model.generation + 1,
      weights: nextWeights,
      thresholds: nextThresholds,
      meta: model.meta || null,
    };
    saveModel(model);
    const afterMetrics = evaluateStored("backtest", model) || evaluateStored("live", model);
    insertTuning({
      mode: reason.startsWith("walk") ? "backtest" : "live",
      generation: model.generation,
      ts: Date.now(),
      reason,
      diff_json: JSON.stringify({ before, after: snapshotModel() }),
      before_accuracy: beforeMetrics?.accuracy ?? null,
      after_accuracy: afterMetrics?.accuracy ?? beforeMetrics?.accuracy ?? null,
      before_pnl: beforeMetrics?.pnl ?? null,
      after_pnl: afterMetrics?.pnl ?? beforeMetrics?.pnl ?? null,
      before_json: JSON.stringify(before),
      after_json: JSON.stringify(snapshotModel()),
    });
    state.tuning.message = `Generation ${model.generation} saved`;
    return { ok: true, model, changed };
  } finally {
    state.tuning.running = false;
  }
}

function snapshotModel() {
  return {
    generation: model.generation,
    weights: { ...model.weights },
    thresholds: { ...model.thresholds },
    meta: model.meta
      ? {
          trainedOn: model.meta.trainedOn,
          calibratedOn: model.meta.calibratedOn,
          calibration: model.meta.calibration || null,
          temperature: model.meta.temperature ?? null,
          skills: model.meta.skills || null,
          blend: model.meta.blend || null,
        }
      : null,
  };
}

function evaluateStored(mode, currentModel) {
  const rows = allResolved(mode).filter((r) => r.votes_json);
  if (!rows.length) return null;
  let wins = 0;
  let traded = 0;
  let pnl = 0;
  let bank = currentModel.thresholds.startingBankroll;
  for (const row of rows) {
    const votes = JSON.parse(row.votes_json);
    const specialists = votes.filter((v) => v.id !== "arbiter");
    const ctx = {
      polyUp: row.entry_up ?? row.poly_up,
      polyDown: row.entry_down ?? row.poly_down,
      spot: row.btc_close ?? row.btc_open,
      strike: row.btc_open,
    };
    const arb = arbiterBot(ctx, specialists, currentModel.weights, currentModel.thresholds, bank);
    if (arb.call === "SKIP") continue;
    traded += 1;
    const win = arb.call === row.outcome;
    if (win) wins += 1;
    const pnlOne = paperPnl(arb.call, row.outcome, arb.stake, arb.shares);
    pnl += pnlOne;
    bank += pnlOne;
  }
  return {
    traded,
    accuracy: traded ? wins / traded : null,
    pnl,
  };
}

function metricsFromRows(rows) {
  const traded = rows.filter((r) => r.call !== "SKIP");
  const priced = traded.filter((r) => r.entryPrice != null && r.stake > 0);
  const wins = traded.filter((r) => r.call === r.outcome);
  const aTier = traded.filter((r) => r.convictionTier === "A");
  const aWins = aTier.filter((r) => r.call === r.outcome);
  const pnl = priced.reduce((a, r) => a + r.pnl, 0);
  const grossWin = priced.reduce((a, r) => a + Math.max(0, r.pnl), 0);
  const grossLoss = Math.abs(priced.reduce((a, r) => a + Math.min(0, r.pnl), 0));
  const brierSum = traded.reduce((sum, r) => sum + brier(r.modelProb ?? 0.5, r.outcome === "UP"), 0);
  return {
    windows: rows.length,
    traded: traded.length,
    priced: priced.length,
    skipped: rows.length - traded.length,
    wins: wins.length,
    losses: traded.length - wins.length,
    accuracy: traded.length ? wins.length / traded.length : null,
    aTierTraded: aTier.length,
    aTierWins: aWins.length,
    aTierAccuracy: aTier.length ? aWins.length / aTier.length : null,
    brier: traded.length ? brierSum / traded.length : null,
    pnl,
    profitFactor: grossLoss ? grossWin / grossLoss : grossWin ? 99 : null,
    selectivity: rows.length ? traded.length / rows.length : null,
  };
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function runWalkForward({ hours = 72, generations = 1 } = {}) {
  if (state.backtest.running) return { ok: false, message: "Backtest already running" };
  state.backtest = { running: true, progress: 0.02, message: "Fetching historical BTC candles", error: null };
  try {
    applySettingsToModel();
    const lookbackSec = hours * 3600 + 3600;
    const c1 = await fetchCandles({ granularity: 60, lookbackSec });
    const c5 = await fetchCandles({ granularity: 300, lookbackSec });
    state.backtest.progress = 0.12;
    state.backtest.message = "Building 5-minute windows";

    const end = windowStartUnix() - 300;
    const start = end - hours * 3600;
    const starts = [];
    for (let t = start - (start % 300); t <= end; t += 300) starts.push(t);

    const candleMap = new Map(c1.candles.map((c) => [c.t, c]));
    const windows = [];
    for (const windowStart of starts) {
      const openC = candleMap.get(windowStart);
      const closeC = candleMap.get(windowStart + 240);
      if (!openC || !closeC) continue;
      windows.push({
        windowStart,
        open: openC.o,
        close: closeC.c,
        spotOutcome: spotOutcome(openC.o, closeC.c),
      });
    }

    state.backtest.message = `Fetching Polymarket resolutions for ${windows.length} windows`;
    await mapPool(windows, 3, async (w, idx) => {
      try {
        const event = await fetchPolymarketEvent(w.windowStart);
        w.event = event;
        w.polyOutcome = event.polyOutcome;
        w.title = event.title;
        if (event.upTokenId) {
          const entryTs = w.windowStart + LOCK_AT_SECONDS;
          const [entryUp, entryDown, openUp] = await Promise.all([
            fetchPriceAsOf(event.upTokenId, entryTs),
            event.downTokenId ? fetchPriceAsOf(event.downTokenId, entryTs) : Promise.resolve(null),
            fetchPriceAsOf(event.upTokenId, w.windowStart),
          ]);
          w.entryUp = entryUp;
          w.entryDown = entryDown ?? (entryUp != null ? 1 - entryUp : null);
          w.openUp = openUp;
          w.official = Boolean(event.polyOutcome);
        }
      } catch (err) {
        w.fetchError = err.message;
      }
      try {
        const path = await fetchWindowPath(w.windowStart);
        if (path?.p90) {
          w.spot90 = path.p90;
          w.spot90Source = path.source;
          w.p30 = path.p30;
          w.p60 = path.p60;
        } else {
          const spot90 = await fetchSpotAt(w.windowStart + LOCK_AT_SECONDS);
          if (spot90?.price) {
            w.spot90 = spot90.price;
            w.spot90Source = spot90.source;
          }
        }
      } catch (err) {
        w.spot90Error = err.message;
      }
      if (idx % 8 === 0) {
        state.backtest.progress = 0.12 + 0.38 * (idx / windows.length);
        await new Promise((resolve) => setImmediate(resolve));
      }
    });

    clearMode("backtest");
    resetBotStats("backtest");
    insertEquity("backtest", model.thresholds.startingBankroll, 0);

    const usable = windows.filter((w) => w.spotOutcome);
    const split = Math.max(12, Math.floor(usable.length * 0.75));
    const train = usable.slice(0, split);
    const validation = usable.slice(split);

    let current = {
      generation: model.generation,
      weights: { ...DEFAULT_WEIGHTS },
      thresholds: {
        ...DEFAULT_THRESHOLDS,
        entrySeconds: LOCK_AT_SECONDS,
        startingBankroll: model.thresholds.startingBankroll,
        maxStakePct: model.thresholds.maxStakePct,
        kellyFraction: model.thresholds.kellyFraction,
      },
    };

    state.backtest.message = "Fitting walk-forward logistic meta-model on train windows only";
    state.backtest.progress = 0.55;
    const rawTrain = await simulateWindows(train, current, c1.candles, c5.candles, "train");
    const metaModel = trainMetaModel(rawTrain);
    current = {
      ...current,
      generation: model.generation + 1,
      meta: metaModel,
      weights: skillWeights(metaModel?.skills),
    };
    insertTuning({
      mode: "backtest",
      generation: current.generation,
      ts: Date.now(),
      reason: "Walk-forward logistic meta-model and Platt calibration fit on train windows only",
      diff_json: JSON.stringify({ trainedOn: metaModel?.trainedOn ?? 0, calibratedOn: metaModel?.calibratedOn ?? 0 }),
      before_accuracy: metricsFromRows(rawTrain).accuracy,
      after_accuracy: null,
      before_pnl: metricsFromRows(rawTrain).pnl,
      after_pnl: null,
      before_json: JSON.stringify(snapshotLike(current)),
      after_json: JSON.stringify({ meta: Boolean(metaModel) }),
    });
    await new Promise((r) => setImmediate(r));

    const finalTrain = await simulateWindows(train, current, c1.candles, c5.candles, "train");
    const finalVal = await simulateWindows(validation, current, c1.candles, c5.candles, "validation");
    const validationBots = specialistMetrics(finalVal);
    const trainBots = specialistMetrics(finalTrain);
    const leaveOneOut = await leaveOneBotOut(rawTrain, finalVal);
    const arbiterBeatsSpecialists = SPECIALIST_IDS.every(
      (id) =>
        (validationBots.arbiter?.accuracy ?? 0) + 1e-12 >= (validationBots[id]?.accuracy ?? 1) &&
        (validationBots.arbiter?.brier ?? 1) <= (validationBots[id]?.brier ?? 0) + 1e-12
    );
    const genReports = [
      {
        generation: current.generation,
        train: metricsFromRows(finalTrain),
        validation: metricsFromRows(finalVal),
        model: snapshotLike(current),
      },
    ];
    const lastLog = genReports[genReports.length - 1];
    if (lastLog) {
      const afterM = metricsFromRows(finalVal);
      insertTuning({
        mode: "backtest",
        generation: current.generation,
        ts: Date.now(),
        reason: "Walk-forward final validation after last generation",
        diff_json: JSON.stringify({ validationBefore: lastLog.validation, validationAfter: afterM }),
        before_accuracy: lastLog.validation.accuracy,
        after_accuracy: afterM.accuracy,
        before_pnl: lastLog.validation.pnl,
        after_pnl: afterM.pnl,
        before_json: JSON.stringify(lastLog.model),
        after_json: JSON.stringify(snapshotLike(current)),
      });
    }

    let bank = current.thresholds.startingBankroll;
    const persisted = [...finalTrain, ...finalVal].sort((a, b) => a.windowStart - b.windowStart);
    resetBotStats("backtest");
    for (const row of persisted) {
      const pnl = row.call === "SKIP" ? 0 : paperPnl(row.call, row.outcome, row.stake, row.shares);
      if (row.call !== "SKIP") bank += pnl;
      upsertWindow({
        mode: "backtest",
        window_start: row.windowStart,
        slug: slugFor(row.windowStart),
        title: row.title || slugFor(row.windowStart),
        polymarket_url: eventUrl(row.windowStart),
        status: "resolved",
        btc_open: row.open,
        btc_close: row.close,
        btc_open_source: `${c1.source}-1m-open`,
        btc_close_source: `${c1.source}-1m-close`,
        spot_outcome: row.spotOutcome,
        poly_outcome: row.polyOutcome,
        outcome: row.outcome,
        actual_outcome: row.outcome,
        is_correct: row.call === "SKIP" ? null : row.call === row.outcome ? 1 : 0,
        outcome_source: row.outcomeSource,
        resolution_source: row.resolutionSource,
        conviction_tier: row.convictionTier,
        outcomes_agree: row.polyOutcome ? (row.polyOutcome === row.spotOutcome ? 1 : 0) : null,
        poly_up: row.entryUp,
        poly_down: row.entryDown,
        entry_up: row.entryUp,
        entry_down: row.entryDown,
        ensemble_call: row.call,
        skip_reason: row.skipReason,
        confidence: row.confidence,
        edge: row.edge,
        model_prob: row.modelProb,
        stake: row.stake,
        entry_price: row.entryPrice,
        shares: row.shares,
        pnl,
        bankroll_after: bank,
        generation: current.generation,
        votes_json: JSON.stringify(row.votes),
        rationale: row.rationale,
        locked_at: (row.windowStart + current.thresholds.entrySeconds) * 1000,
        resolved_at: (row.windowStart + 300) * 1000,
        created_at: Date.now(),
      });
      for (const vote of row.votes) {
        const mapped = vote.id === "arbiter" ? (vote.call === "SKIP" ? "SKIP" : vote.call) : vote.vote;
        recordBotResult("backtest", vote.id, mapped, row.outcome, vote.probability);
      }
      insertEquity("backtest", bank, bank - current.thresholds.startingBankroll);
      if (persisted.indexOf(row) % 12 === 0) await new Promise((resolve) => setImmediate(resolve));
    }

    model = current;
    saveModel(model);
    setMeta("backtestHours", hours);
    setMeta("backtestCompletedAt", Date.now());
    setMeta("backtestRules", BACKTEST_RULES);
    setMeta("backtestSource", c1.source);
    setMeta(
      "backtestSummary",
      JSON.stringify({
        hours,
        windows: persisted.length,
        train: metricsFromRows(finalTrain),
        validation: metricsFromRows(finalVal),
        generations: genReports,
        candleSource: c1.source,
        splitIndex: split,
        officialOutcomes: persisted.filter((row) => row.resolutionSource === "polymarket_official").length,
        pricedWindows: persisted.filter((row) => row.entryPrice != null).length,
        spot90Windows: windows.filter((w) => w.spot90 != null).length,
        split: "chronological 75/25; meta-model and Platt fit on train only",
        lookahead: "features use Kraken spot at t=90s when available and only 1m candles closed by t=90s; Polymarket prices are as-of the 90s lock; logistic coefficients use the first 75% of train and temperature scaling uses the remaining train holdout; validation is never used for fitting",
        calibration: current.meta?.calibration || null,
        temperature: current.meta?.temperature ?? null,
        blend: current.meta?.blend || null,
        skills: current.meta?.skills || null,
        trainBots,
        validationBots,
        leaveOneOut,
        arbiterBeatsSpecialists,
      })
    );
    state.backtest = {
      running: false,
      progress: 1,
      message: `Walk-forward complete · ${persisted.length} windows`,
      error: null,
    };
    return { ok: true, summary: JSON.parse(getMeta("backtestSummary")) };
  } catch (err) {
    state.backtest = { running: false, progress: 0, message: "Backtest failed", error: err.message };
    throw err;
  }
}

function specialistMetrics(rows) {
  const out = {};
  for (const id of [...SPECIALIST_IDS, "arbiter"]) {
    let wins = 0;
    let scored = 0;
    let brierSum = 0;
    for (const row of rows) {
      const vote = row.votes.find((item) => item.id === id);
      if (!vote) continue;
      const prob = id === "arbiter" ? row.modelProb : vote.probability;
      const call = id === "arbiter" ? row.call : prob >= 0.5 ? "UP" : "DOWN";
      if (call !== "UP" && call !== "DOWN") continue;
      scored += 1;
      if (call === row.outcome) wins += 1;
      brierSum += brier(prob, row.outcome === "UP");
    }
    out[id] = {
      scored,
      wins,
      accuracy: scored ? wins / scored : null,
      brier: scored ? brierSum / scored : null,
    };
  }
  return out;
}

async function leaveOneBotOut(trainRows, validationRows) {
  const results = [];
  for (const id of SPECIALIST_IDS) {
    const meta = trainMetaModel(trainRows, { omit: id });
    let wins = 0;
    let brierSum = 0;
    for (const row of validationRows) {
      const pred = predictMeta(row.features, meta, row.botProbs);
      const prob = pred?.probUp ?? 0.5;
      const call = prob >= 0.5 ? "UP" : "DOWN";
      if (call === row.outcome) wins += 1;
      brierSum += brier(prob, row.outcome === "UP");
    }
    results.push({
      omitted: id,
      accuracy: validationRows.length ? wins / validationRows.length : null,
      brier: validationRows.length ? brierSum / validationRows.length : null,
    });
    await new Promise((resolve) => setImmediate(resolve));
  }
  return results;
}

function snapshotLike(m) {
  return { generation: m.generation, weights: { ...m.weights }, thresholds: { ...m.thresholds } };
}

async function simulateWindows(windows, current, candles1m, candles5m, splitName) {
  const rows = [];
  let bank = current.thresholds.startingBankroll;
  for (const w of windows) {
    if (rows.length % 8 === 0) await new Promise((resolve) => setImmediate(resolve));
    const entryTs = w.windowStart + LOCK_AT_SECONDS;
    const hist1 = closedCandles(candles1m, entryTs, 60);
    const hist5 = closedCandles(candles5m, w.windowStart, 300);
    const first = hist1.find((c) => c.t === w.windowStart);
    const spot = w.spot90 ?? first?.c ?? w.open;
    const priced = w.entryUp != null;
    const ctx = {
      windowStart: w.windowStart,
      spot,
      strike: w.open,
      secondsLeft: 300 - LOCK_AT_SECONDS,
      candles1m: hist1,
      candles5m: hist5,
      book: null,
      trades: reconstructTradesFromCandles(hist1.slice(-8)),
      tradeSource: "candle-proxy",
      venues: [],
      leadLag: 0,
      polyUp: w.entryUp ?? null,
      polyDown: w.entryDown ?? (w.entryUp != null ? 1 - w.entryUp : null),
      polyUpOpen: w.openUp ?? null,
      clobSpread: null,
      path: { p0: w.open, p30: w.p30 ?? null, p60: w.p60 ?? first?.c ?? null, p90: spot },
      spotSource: w.spot90Source || "closed-1m",
      allowMissingPrice: !priced,
      splitName,
    };
    const ensemble = runEnsemble(ctx, current, bank);
    const outcome = w.polyOutcome || w.spotOutcome;
    const resolutionSource = w.polyOutcome ? "polymarket_official" : "chainlink_spot_fallback";
    const outcomeSource = resolutionSource;
    const call = ensemble.arbiter.call;
    const stake = priced && call !== "SKIP" ? ensemble.arbiter.stake : 0;
    const shares = priced && call !== "SKIP" ? ensemble.arbiter.shares : 0;
    const pnl = call === "SKIP" || !priced ? 0 : paperPnl(call, outcome, stake, shares);
    if (call !== "SKIP" && priced) bank += pnl;
    rows.push({
      windowStart: w.windowStart,
      open: w.open,
      close: w.close,
      spotOutcome: w.spotOutcome,
      polyOutcome: w.polyOutcome || null,
      outcome,
      outcomeSource,
      resolutionSource,
      convictionTier: ensemble.arbiter.convictionTier,
      features: ensemble.arbiter.features || featureVector(ctx, ensemble.specialists),
      botProbs: ensemble.arbiter.botProbs || Object.fromEntries(ensemble.specialists.map((bot) => [bot.id, bot.probability])),
      title: w.title,
      entryUp: w.entryUp ?? null,
      entryDown: w.entryDown ?? null,
      call,
      skipReason: ensemble.arbiter.skipReason,
      confidence: ensemble.arbiter.confidence,
      edge: ensemble.arbiter.edge,
      modelProb: ensemble.arbiter.modelProb,
      stake,
      shares,
      entryPrice: ensemble.arbiter.entryPrice,
      pnl,
      votes: ensemble.votes,
      rationale: ensemble.arbiter.rationale,
    });
  }
  return rows;
}

function reconstructTradesFromCandles(candles) {
  const trades = [];
  for (const c of candles) {
    const up = c.c >= c.o;
    trades.push({
      price: c.c,
      size: Math.max(c.v, 0.0001),
      side: up ? "buy" : "sell",
      time: new Date(c.t * 1000).toISOString(),
    });
  }
  return trades;
}

async function tuneFromRows(rows, current, trainWindows, candles1m, candles5m) {
  const weights = { ...current.weights };
  const ids = Object.keys(weights);
  for (const id of ids) {
    let wins = 0;
    let scored = 0;
    let brierSum = 0;
    for (const row of rows) {
      const vote = row.votes.find((v) => v.id === id);
      if (!vote || vote.vote === "ABSTAIN") continue;
      scored += 1;
      if (vote.vote === row.outcome) wins += 1;
      brierSum += brier(vote.probability, row.outcome === "UP");
    }
    if (!scored) continue;
    const acc = wins / scored;
    const brierAvg = brierSum / scored;
    weights[id] = Math.max(0.06, weights[id] * Math.exp(1.5 * (acc - 0.5) - 0.7 * (brierAvg - 0.25)));
  }
  const sum = ids.reduce((a, id) => a + weights[id], 0);
  for (const id of ids) weights[id] /= sum;

  const candidate = { generation: current.generation, weights, thresholds: { ...current.thresholds } };
  const grid = [];
  for (const marketBlend of [0.35, 0.5, 0.65]) {
    for (const minStakePct of [0.003, 0.005, 0.008]) {
      for (const maxStakePct of [0.015, 0.02, 0.03]) {
        grid.push({ marketBlend, minStakePct, maxStakePct, entrySeconds: LOCK_AT_SECONDS });
      }
    }
  }
  const tradeable = trainWindows.filter((w) => w.entryUp != null).length || trainWindows.length;
  const minTrades = Math.max(8, Math.round(tradeable * 0.85));
  let best = null;
  for (const tweak of grid) {
    await new Promise((resolve) => setImmediate(resolve));
    const trial = {
      ...candidate,
      thresholds: { ...candidate.thresholds, ...tweak },
    };
    const scored = metricsFromRows(await simulateWindows(trainWindows, trial, candles1m, candles5m, "train-grid"));
    const meets = (scored.traded || 0) >= minTrades;
    const hitTarget = (scored.accuracy ?? 0) >= 0.75 ? 1 : 0;
    const rank = [
      meets ? 1 : 0,
      hitTarget,
      scored.accuracy ?? 0,
      scored.pnl ?? 0,
      scored.traded ?? 0,
    ];
    const better =
      !best ||
      rank[0] > best.rank[0] ||
      (rank[0] === best.rank[0] && rank[1] > best.rank[1]) ||
      (rank[0] === best.rank[0] && rank[1] === best.rank[1] && rank[2] > best.rank[2]) ||
      (rank[0] === best.rank[0] && rank[1] === best.rank[1] && rank[2] === best.rank[2] && rank[3] > best.rank[3]);
    if (better) {
      best = { trial, scored, rank };
    }
  }
  return best ? best.trial : candidate;
}

async function reconcilePolymarket(row) {
  if (row.resolution_source === "polymarket_official" || row.outcome_source === "polymarket_official" || !row.window_start) return;
  const event = await safe("reconcile-poly", () => fetchPolymarketEvent(row.window_start));
  if (!event?.polyOutcome) return;
  const outcome = event.polyOutcome;
  const call = row.ensemble_call || "SKIP";
  const oldPnl = row.pnl || 0;
  const pnl = paperPnl(call, outcome, row.stake || 0, row.shares || 0);
  if (call !== "SKIP" && row.status === "resolved") {
    bankroll += pnl - oldPnl;
    setSetting("bankroll", bankroll.toFixed(4));
    insertEquity("live", bankroll, bankroll - model.thresholds.startingBankroll);
  }
  upsertWindow({
    ...row,
    poly_outcome: outcome,
    outcome,
    actual_outcome: outcome,
    is_correct: call === "SKIP" ? null : call === outcome ? 1 : 0,
    outcome_source: "polymarket_official",
    resolution_source: "polymarket_official",
    outcomes_agree: row.spot_outcome ? (row.spot_outcome === outcome ? 1 : 0) : null,
    poly_up: event.upPrice ?? row.poly_up,
    poly_down: event.downPrice ?? row.poly_down,
    pnl,
    bankroll_after: bankroll,
  });
}

async function resolveDueWindows() {
  const current = windowStartUnix();
  const recent = listWindows("live", { limit: 40 });
  const pending = recent.filter((r) => r.window_start < current && r.status !== "resolved");
  for (const row of pending) {
    if (row.status === "watching" && !row.locked_at) {
      upsertWindow({
        ...row,
        status: "skipped",
        ensemble_call: "SKIP",
        skip_reason: row.skip_reason || "Window closed before the 90-second lock",
        locked_at: Date.now(),
        stake: 0,
      });
    }
    await resolveWindow(row.window_start);
  }
  const unresolvedPoly = recent.filter(
    (r) => r.status === "resolved" && r.resolution_source !== "polymarket_official" && current - r.window_start < 3600
  );
  for (const row of unresolvedPoly) {
    await reconcilePolymarket(row);
  }
}

export async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    applySettingsToModel();
    const live = await refreshLiveMarket();
    if (live) await lockPrediction(live);
    await resolveDueWindows();
    state.lastTickAt = Date.now();
    state.feedErrors = state.feedErrors.slice(0, 6);
  } catch (err) {
    state.feedErrors = [`tick: ${err.message}`, ...state.feedErrors].slice(0, 8);
  } finally {
    ticking = false;
  }
}

export function startLoop() {
  if (loopTimer) return;
  tick();
  loopTimer = setInterval(tick, 1000);
  setInterval(() => {
    const live = state.live;
    if (!live || live.windowStart !== windowStartUnix()) return;
    if (nowSec() - live.windowStart < LOCK_AT_SECONDS) return;
    lockPrediction(live).catch(() => {});
  }, 1000);
}

export function getPublicState() {
  applySettingsToModel();
  const liveStats = computeModeStats("live");
  const backStats = computeModeStats("backtest");
  const liveBots = decorateBotStats("live");
  const backBots = decorateBotStats("backtest");
  let backtestSummary = null;
  try {
    backtestSummary = JSON.parse(getMeta("backtestSummary", "null"));
  } catch {
    backtestSummary = null;
  }
  return {
    now: Date.now(),
    paperMode: true,
    model: snapshotModel(),
    bankroll,
    settings: {
      startingBankroll: model.thresholds.startingBankroll,
      maxStakePct: model.thresholds.maxStakePct,
      kellyFraction: model.thresholds.kellyFraction,
      entrySeconds: model.thresholds.entrySeconds,
    },
    live: publicLive(),
    liveStats,
    backStats,
    graduation: graduation(),
    liveBots,
    backBots,
    liveLedger: listWindows("live", { limit: 60 }).map(serializeWindow),
    backLedger: listWindows("backtest", { limit: 80 }).map(serializeWindow),
    equityLive: listEquity("live"),
    equityBacktest: listEquity("backtest"),
    tuningLog: listTuning(40),
    backtest: state.backtest,
    backtestSummary,
    tuning: state.tuning,
    feedErrors: state.feedErrors,
    lastTickAt: state.lastTickAt,
  };
}

function decorateBotStats(mode) {
  const stats = getBotStats(mode);
  return stats.map((s) => ({
    ...s,
    accuracy: s.scored ? s.wins / s.scored : null,
    brier: s.scored ? s.brier_sum / s.scored : null,
  }));
}

function publicLive() {
  if (!state.live) return null;
  const row = getWindow("live", state.live.windowStart);
  const elapsed = nowSec() - state.live.windowStart;
  return {
    ...state.live,
    elapsed,
    secondsLeft: Math.max(0, state.live.windowStart + 300 - nowSec()),
    lockAtSeconds: LOCK_AT_SECONDS,
    prediction: row
      ? {
          status: row.status,
          ensemble_call: row.ensemble_call,
          skip_reason: row.skip_reason,
          confidence: row.confidence,
          edge: row.edge,
          stake: row.stake,
          entry_price: row.entry_price,
          locked_at: row.locked_at,
          rationale: row.rationale,
          conviction_tier: row.conviction_tier,
          votes: row.votes_json ? JSON.parse(row.votes_json) : [],
        }
      : state.live.prediction,
  };
}

function serializeWindow(row) {
  if (!row) return null;
    const { votes_json, ...rest } = decorateResolution(row);
  return {
    ...rest,
    result: gradeLabel(row),
    votes: votes_json ? JSON.parse(votes_json) : [],
  };
}

export function updateSettings(body) {
  if (body.startingBankroll != null) {
    const n = Number(body.startingBankroll);
    if (n >= 100) {
      setSetting("startingBankroll", n);
      model.thresholds.startingBankroll = n;
    }
  }
  if (body.maxStakePct != null) {
    const n = Number(body.maxStakePct);
    if (n > 0 && n <= 0.1) {
      setSetting("maxStakePct", n);
      model.thresholds.maxStakePct = n;
    }
  }
  if (body.kellyFraction != null) {
    const n = Number(body.kellyFraction);
    if (n > 0 && n <= 1) {
      setSetting("kellyFraction", n);
      model.thresholds.kellyFraction = n;
    }
  }
  model.thresholds.entrySeconds = LOCK_AT_SECONDS;
  setSetting("entrySeconds", LOCK_AT_SECONDS);
  saveModel(model);
  return getPublicState().settings;
}

export function resetPaperBankroll() {
  const start = Number(getSetting("startingBankroll", 10000));
  bankroll = start;
  setSetting("bankroll", bankroll);
  insertEquity("live", bankroll, 0);
  return bankroll;
}

export function maybeStartBacktest() {
  const rules = getMeta("backtestRules");
  const done = getMeta("backtestCompletedAt");
  if (!done || rules !== BACKTEST_RULES) {
    runWalkForward({ hours: 72, generations: 1 }).catch((err) => {
      state.backtest.error = err.message;
    });
    return;
  }
  let windows = "";
  try {
    windows = JSON.parse(getMeta("backtestSummary", "{}")).windows || "";
  } catch {
    windows = "";
  }
  state.backtest = {
    running: false,
    progress: 1,
    message: windows ? `Walk-forward complete · ${windows} windows` : "Walk-forward complete",
    error: null,
  };
}

export function currentModel() {
  return model;
}

export { gradeLabel };
