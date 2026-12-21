import {
  DEFAULT_THRESHOLDS,
  DEFAULT_WEIGHTS,
  allResolved,
  clearMode,
  getBotStats,
  getMeta,
  getSetting,
  getWindow,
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
  candlesUntil,
  eventUrl,
  fetchCandles,
  fetchClobBook,
  fetchClobMidpoint,
  fetchPolymarketEvent,
  fetchPriceHistory,
  fetchSpotBook,
  fetchTicker,
  fetchTrades,
  priceAtOrBefore,
  slugFor,
  windowStartUnix,
} from "./feeds.mjs";
import { atr, brier } from "./indicators.mjs";
import { arbiterBot, runEnsemble } from "./bots.mjs";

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

async function refreshLiveMarket() {
  const windowStart = windowStartUnix();
  const secondsLeft = windowStart + 300 - nowSec();
  const [ticker, candles1m, candles5m, book, trades, event] = await Promise.all([
    safe("ticker", fetchTicker),
    safe("candles1m", () => fetchCandles({ granularity: 60, lookbackSec: 6 * 3600 })),
    safe("candles5m", () => fetchCandles({ granularity: 300, lookbackSec: 24 * 3600 })),
    safe("book", fetchSpotBook),
    safe("trades", fetchTrades),
    safe("polymarket", () => fetchPolymarketEvent(windowStart)),
  ]);

  let upMid = event?.upPrice ?? null;
  let downMid = event?.downPrice ?? null;
  let clobSpread = event?.spread ?? null;
  let upBook = null;
  if (event?.upTokenId) {
    const [mid, bookUp] = await Promise.all([
      safe("clob-mid", () => fetchClobMidpoint(event.upTokenId)),
      safe("clob-book", () => fetchClobBook(event.upTokenId)),
    ]);
    if (mid != null) upMid = mid;
    if (bookUp?.mid != null) upMid = bookUp.mid;
    if (bookUp?.spread != null) clobSpread = bookUp.spread;
    upBook = bookUp;
    if (upMid != null) downMid = 1 - upMid;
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
  const atrPct = ticker?.price ? atr(c1, 14) / ticker.price : 0;
  const ctx = {
    spot: ticker?.price ?? null,
    strike: btcOpen,
    secondsLeft,
    candles1m: c1,
    candles5m: candles5m?.candles || [],
    book,
    trades: trades?.trades || [],
    tradeSource: trades?.source || null,
    polyUp: upMid,
    polyDown: downMid,
    polyUpOpen: existing?.entry_up ?? event?.upPrice ?? null,
    clobSpread,
    atrPct,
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
    btcPrice: ticker?.price ?? null,
    delta: ticker?.price != null && btcOpen != null ? ticker.price - btcOpen : null,
    deltaPct: ticker?.price != null && btcOpen ? (ticker.price - btcOpen) / btcOpen : null,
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
  if (!polyOutcome && age < 45) {
    return row;
  }

  const outcome = polyOutcome || spot;
  const outcomeSource = polyOutcome ? "polymarket" : spot ? "spot-proxy" : null;
  if (!outcome) return row;

  const call = row.ensemble_call || "SKIP";
  const pnl = paperPnl(call, outcome, row.stake || 0, row.shares || 0);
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
    outcome_source: outcomeSource,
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
  const traded = rows.filter((r) => r.ensemble_call === "UP" || r.ensemble_call === "DOWN");
  const wins = traded.filter((r) => r.ensemble_call === r.outcome);
  const losses = traded.filter((r) => r.ensemble_call !== r.outcome);
  const skips = rows.filter((r) => r.ensemble_call === "SKIP" || r.status === "skipped");
  const pnl = traded.reduce((a, r) => a + (r.pnl || 0), 0);
  const grossWin = wins.reduce((a, r) => a + Math.max(0, r.pnl || 0), 0);
  const grossLoss = Math.abs(losses.reduce((a, r) => a + Math.min(0, r.pnl || 0), 0));
  let streak = 0;
  for (let i = traded.length - 1; i >= 0; i--) {
    if (traded[i].ensemble_call === traded[i].outcome) streak += 1;
    else break;
  }
  const recent = traded.slice(-30);
  const recentWins = recent.filter((r) => r.ensemble_call === r.outcome).length;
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
    const nextWeights = { ...model.weights };
    const ids = Object.keys(nextWeights);
    let changed = false;
    for (const id of ids) {
      const live = liveStats.find((s) => s.bot_id === id);
      const back = backStats.find((s) => s.bot_id === id);
      const scored = (live?.scored || 0) + (back?.scored || 0);
      if (!scored) continue;
      const wins = (live?.wins || 0) + (back?.wins || 0);
      const acc = wins / scored;
      const brierAvg = ((live?.brier_sum || 0) + (back?.brier_sum || 0)) / scored;
      const reward = Math.exp(1.4 * (acc - 0.5) - 0.8 * (brierAvg - 0.25));
      nextWeights[id] = Math.max(0.06, nextWeights[id] * reward);
      changed = true;
    }
    const sum = ids.reduce((a, id) => a + nextWeights[id], 0);
    for (const id of ids) nextWeights[id] = nextWeights[id] / sum;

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
  const wins = traded.filter((r) => r.call === r.outcome);
  const pnl = traded.reduce((a, r) => a + r.pnl, 0);
  return {
    windows: rows.length,
    traded: traded.length,
    skipped: rows.length - traded.length,
    wins: wins.length,
    accuracy: traded.length ? wins.length / traded.length : null,
    pnl,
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

export async function runWalkForward({ hours = 24, generations = 5 } = {}) {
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
    await mapPool(windows, 6, async (w, idx) => {
      try {
        const event = await fetchPolymarketEvent(w.windowStart);
        w.event = event;
        w.polyOutcome = event.polyOutcome;
        w.title = event.title;
        if (event.upTokenId) {
          const history = await fetchPriceHistory(event.upTokenId, { interval: "1d", bucketSeconds: 60 });
          const entryTs = w.windowStart + LOCK_AT_SECONDS;
          w.entryUp = priceAtOrBefore(history, entryTs);
          if (w.entryUp != null) w.entryDown = 1 - w.entryUp;
          const openUp = priceAtOrBefore(history, w.windowStart);
          w.openUp = openUp;
        }
      } catch (err) {
        w.fetchError = err.message;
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
    const split = Math.max(12, Math.floor(usable.length * 0.6));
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

    const genReports = [];
    for (let g = 1; g <= generations; g++) {
      state.backtest.message = `Walk-forward generation ${g}/${generations}`;
      state.backtest.progress = 0.52 + 0.4 * ((g - 1) / generations);
      const trainRows = await simulateWindows(train, current, c1.candles, c5.candles, "train");
      const valRows = await simulateWindows(validation, current, c1.candles, c5.candles, "validation");
      const trainM = metricsFromRows(trainRows);
      const valM = metricsFromRows(valRows);
      genReports.push({ generation: g, train: trainM, validation: valM, model: snapshotLike(current) });

      const before = snapshotLike(current);
      current = await tuneFromRows(trainRows, current, train, c1.candles, c5.candles);
      current.generation = model.generation + g;
      insertTuning({
        mode: "backtest",
        generation: current.generation,
        ts: Date.now(),
        reason: `Walk-forward generation ${g}: train-fit weights/thresholds, scored on held-out validation windows`,
        diff_json: JSON.stringify({ before, after: snapshotLike(current) }),
        before_accuracy: valM.accuracy,
        after_accuracy: null,
        before_pnl: valM.pnl,
        after_pnl: null,
        before_json: JSON.stringify(before),
        after_json: JSON.stringify(snapshotLike(current)),
      });
      await new Promise((r) => setImmediate(r));
    }

    const finalTrain = await simulateWindows(train, current, c1.candles, c5.candles, "train");
    const finalVal = await simulateWindows(validation, current, c1.candles, c5.candles, "validation");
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
        outcome_source: row.outcomeSource,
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
    setMeta("backtestRules", "always-trade-90s");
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

function snapshotLike(m) {
  return { generation: m.generation, weights: { ...m.weights }, thresholds: { ...m.thresholds } };
}

async function simulateWindows(windows, current, candles1m, candles5m, splitName) {
  const rows = [];
  let bank = current.thresholds.startingBankroll;
  for (const w of windows) {
    if (rows.length % 8 === 0) await new Promise((resolve) => setImmediate(resolve));
    const entryTs = w.windowStart + LOCK_AT_SECONDS;
    const hist1 = candlesUntil(candles1m, entryTs);
    const hist5 = candlesUntil(candles5m, w.windowStart + 1);
    const spotCandle = candles1m.filter((c) => c.t < entryTs).at(-1);
    const spot = spotCandle?.c ?? w.open;
    const atrPct = spot ? atr(hist1, 14) / spot : 0;
    const ctx = {
      spot,
      strike: w.open,
      secondsLeft: 300 - LOCK_AT_SECONDS,
      candles1m: hist1,
      candles5m: hist5,
      book: null,
      trades: reconstructTradesFromCandles(hist1.slice(-8)),
      tradeSource: "candle-proxy",
      polyUp: w.entryUp ?? null,
      polyDown: w.entryDown ?? (w.entryUp != null ? 1 - w.entryUp : null),
      polyUpOpen: w.openUp ?? null,
      clobSpread: null,
      atrPct,
      splitName,
    };
    const ensemble = runEnsemble(ctx, current, bank);
    const outcome = w.polyOutcome || w.spotOutcome;
    const outcomeSource = w.polyOutcome ? "polymarket" : "spot-proxy";
    const call = ensemble.arbiter.call;
    const stake = ensemble.arbiter.stake;
    const shares = ensemble.arbiter.shares;
    const pnl = call === "SKIP" ? 0 : paperPnl(call, outcome, stake, shares);
    if (call !== "SKIP") bank += pnl;
    rows.push({
      windowStart: w.windowStart,
      open: w.open,
      close: w.close,
      spotOutcome: w.spotOutcome,
      polyOutcome: w.polyOutcome || null,
      outcome,
      outcomeSource,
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
  if (row.outcome_source === "polymarket" || !row.window_start) return;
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
    outcome_source: "polymarket",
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
    (r) => r.status === "resolved" && r.outcome_source !== "polymarket" && current - r.window_start < 3600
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
          votes: row.votes_json ? JSON.parse(row.votes_json) : [],
        }
      : state.live.prediction,
  };
}

function serializeWindow(row) {
  if (!row) return null;
  const { votes_json, ...rest } = row;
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
  if (!done || rules !== "always-trade-90s") {
    runWalkForward({ hours: 24, generations: 5 }).catch((err) => {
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
