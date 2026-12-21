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
  fetchVenueCandles,
  fetchKrakenMarks,
  slugFor,
  windowStartUnix,
} from "./feeds.mjs";
import { brier } from "./indicators.mjs";
import { runEnsemble } from "./bots.mjs";
import { SPECIALIST_IDS, skillWeights } from "./quant.mjs";
import { DEFAULT_POLICY, ENTRY_SECONDS } from "./policy.mjs";
import { compositeMinuteTwap, sampleTwap, tradeTwap } from "./twap.mjs";
import { runSniperWalkForward } from "./walkforward.mjs";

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
export const PASS_AT_SECONDS = 90;
export const SIGNAL_OPEN_SECONDS = 20;
let loopTimer = null;
let cutoffTimer = null;
let cutoffArmedFor = null;
let ticking = false;
const pathSamples = new Map();
const firstSeenElapsed = new Map();
const OFFICIAL_WAIT_SEC = 480;
const BACKTEST_RULES = "twap-sniper-90s-cutoff-v4";
const twapSamples = [];
let venueCandleCache = { at: 0, venues: null };

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function applySettingsToModel() {
  const maxStakePct = Number(getSetting("maxStakePct", model.thresholds.maxStakePct));
  const kellyFraction = Number(getSetting("kellyFraction", model.thresholds.kellyFraction));
  const startingBankroll = Number(getSetting("startingBankroll", model.thresholds.startingBankroll));
  model.thresholds.entrySeconds = PASS_AT_SECONDS;
  model.thresholds.maxStakePct = Math.min(maxStakePct || DEFAULT_POLICY.maxStakePct, 0.015);
  model.thresholds.kellyFraction = Math.min(0.25, Math.max(0.15, kellyFraction || DEFAULT_POLICY.kellyFraction));
  model.thresholds.startingBankroll = startingBankroll;
  model.policy = { ...DEFAULT_POLICY, ...(model.meta?.policy || {}) };
  model.policy.maxEntry = Math.min(Number(model.policy.maxEntry) || DEFAULT_POLICY.maxEntry, 0.78);
  model.policy.ultraMaxEntry = model.policy.maxEntry;
  const tunedSeconds = (model.policy.entrySeconds || ENTRY_SECONDS).filter((second) => second <= PASS_AT_SECONDS);
  model.policy.entrySeconds = tunedSeconds.length ? tunedSeconds : ENTRY_SECONDS;
  model.thresholds.policy = model.policy;
}

function spotOutcome(open, close) {
  if (open == null || close == null) return null;
  return close >= open ? "UP" : "DOWN";
}

function paperPnl(call, outcome, stake, shares) {
  if ((call !== "UP" && call !== "DOWN") || !stake) return 0;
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

function rememberTwap(price) {
  const ts = nowSec();
  if (price > 0) twapSamples.push({ ts, price });
  while (twapSamples.length && twapSamples[0].ts < ts - 420) twapSamples.shift();
}

async function venueCandles() {
  if (venueCandleCache.venues && Date.now() - venueCandleCache.at < 45000) return venueCandleCache.venues;
  const pack = await fetchVenueCandles({ lookbackSec: 4 * 3600 });
  venueCandleCache = { at: Date.now(), venues: pack.venues };
  return pack.venues;
}

function liveRisk() {
  const rows = allResolved("live").filter((row) => row.ensemble_call === "UP" || row.ensemble_call === "DOWN");
  let lossStreak = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const outcome = rows[i].actual_outcome || rows[i].outcome;
    if (rows[i].ensemble_call === outcome) break;
    lossStreak += 1;
  }
  const start = Number(getSetting("startingBankroll", 10000));
  const equity = listEquity("live");
  let peak = start;
  for (const point of equity) peak = Math.max(peak, point.bankroll);
  peak = Math.max(peak, bankroll);
  const drawdown = peak > 0 ? (peak - bankroll) / start : 0;
  return { lossStreak, drawdown };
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
  const [tape, candles1m, candles5m, event, previous] = await Promise.all([
    safe("venues", fetchVenueTape),
    safe("candles1m", () => fetchCandles({ granularity: 60, lookbackSec: 6 * 3600 })),
    safe("candles5m", () => fetchCandles({ granularity: 300, lookbackSec: 24 * 3600 })),
    safe("polymarket", () => fetchPolymarketEvent(windowStart)),
    safe("polymarket-prev", () => fetchPolymarketEvent(windowStart - 300)),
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
  const frozenStrike = existing && ["locked", "passed", "skipped", "resolved"].includes(existing.status);
  let btcOpen = frozenStrike ? existing.btc_open : null;
  let btcOpenSource = frozenStrike ? existing.btc_open_source : null;
  const spot = tape?.medianSpot ?? ticker?.price ?? null;
  rememberTwap(spot);
  if (!frozenStrike && event?.priceToBeat > 0) {
    btcOpen = event.priceToBeat;
    btcOpenSource = "polymarket-chainlink-priceToBeat";
  }
  if (!frozenStrike && btcOpen == null && previous?.finalPrice > 0) {
    btcOpen = previous.finalPrice;
    btcOpenSource = "polymarket-chainlink-prior-final";
  }
  if (!frozenStrike && btcOpen == null) {
    const sampled = sampleTwap(twapSamples, windowStart - 60, windowStart);
    if (sampled > 0) {
      btcOpen = sampled;
      btcOpenSource = "composite-sample-twap";
    }
  }
  if (!frozenStrike && btcOpen == null) {
    const marks = await safe("kraken-twap", () => fetchKrakenMarks(windowStart, [0]));
    const krakenTwap = marks ? tradeTwap(marks.trades, windowStart - 60, windowStart) : null;
    if (krakenTwap > 0) {
      btcOpen = krakenTwap;
      btcOpenSource = "kraken-trade-twap";
    }
  }
  if (!frozenStrike && btcOpen == null) {
    const venues = await safe("venue-candles", venueCandles);
    const composite = venues ? compositeMinuteTwap(venues, windowStart) : null;
    if (composite?.price > 0) {
      btcOpen = composite.price;
      btcOpenSource = composite.source;
    }
  }
  if (!frozenStrike && btcOpen == null && existing?.btc_open != null) {
    btcOpen = existing.btc_open;
    btcOpenSource = existing.btc_open_source;
  }

  const c1 = candles1m?.candles || [];
  const elapsedNow = nowSec() - windowStart;
  const path = rememberPath(windowStart, elapsedNow, spot, btcOpen, c1);
  const risk = liveRisk();
  const partialRows = twapSamples.filter((sample) => sample.ts >= windowStart + 240 && sample.ts <= nowSec());
  const partialTwap = elapsedNow >= 240 ? sampleTwap(partialRows, windowStart + 240, nowSec()) : null;
  const ctx = {
    windowStart,
    spot,
    strike: btcOpen,
    elapsed: elapsedNow,
    partialTwap,
    policy: model.policy || DEFAULT_POLICY,
    lossStreak: risk.lossStreak,
    drawdown: risk.drawdown,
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
    passAtSeconds: PASS_AT_SECONDS,
    sniperStatus: sniperLabel(existing, elapsedNow),
    signalOpenSeconds: SIGNAL_OPEN_SECONDS,
    signalCutoffSeconds: PASS_AT_SECONDS,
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
  } else if (!frozenStrike && btcOpen != null && (existing.btc_open !== btcOpen || existing.btc_open_source !== btcOpenSource)) {
    upsertWindow({ ...existing, btc_open: btcOpen, btc_open_source: btcOpenSource, title: state.live.title });
  }

  return state.live;
}

function noteFirstSeen(windowStart, elapsed) {
  if (!firstSeenElapsed.has(windowStart)) firstSeenElapsed.set(windowStart, elapsed);
  if (firstSeenElapsed.size > 8) firstSeenElapsed.delete([...firstSeenElapsed.keys()].sort((a, b) => a - b)[0]);
  return firstSeenElapsed.get(windowStart);
}

function sniperLabel(row, elapsed) {
  const late = String(row?.skip_reason || "").toLowerCase().includes("joined after");
  if (row?.status === "locked" || (row?.status === "resolved" && (row.ensemble_call === "UP" || row.ensemble_call === "DOWN"))) return "LOCKED";
  if (late) return "PASSED — JOINED AFTER 90s CUTOFF";
  if (row?.status === "passed" || row?.ensemble_call === "PASS") return "PASSED (90s CUTOFF)";
  if (row?.status === "skipped" || row?.ensemble_call === "SKIP") return "SKIPPED";
  return elapsed > PASS_AT_SECONDS ? "PASSED (90s CUTOFF)" : "WATCHING (0–90s)";
}

async function lockPrediction(live) {
  const row = getWindow("live", live.windowStart);
  if (!row || row.locked_at || row.status === "locked" || row.status === "resolved" || row.status === "skipped" || row.status === "passed") return;
  if (live.windowStart !== windowStartUnix()) return;
  const elapsedExact = Date.now() / 1000 - live.windowStart;
  const elapsed = Math.floor(elapsedExact);
  const firstSeen = noteFirstSeen(live.windowStart, elapsedExact);
  const joinedLate = firstSeen > PASS_AT_SECONDS + 1;
  const arb = live.ensemble?.arbiter;
  const openAt = Math.min(...(model.policy.entrySeconds || [SIGNAL_OPEN_SECONDS]));
  if (!joinedLate && elapsedExact < openAt) return;
  if (!arb && !joinedLate) return;
  if (elapsedExact >= 300 && !joinedLate) return;
  const wantsTrade = !joinedLate && elapsedExact <= PASS_AT_SECONDS + 0.25 && (arb?.call === "UP" || arb?.call === "DOWN");
  if (!wantsTrade && !joinedLate && elapsedExact < PASS_AT_SECONDS) return;
  const call = wantsTrade ? arb.call : "PASS";
  const skipReason = wantsTrade
    ? null
    : joinedLate
      ? "joined after 90s cutoff"
      : arb?.skipReason || "coin flip protected";
  upsertWindow({
    ...row,
    status: call === "SKIP" ? "skipped" : call === "PASS" ? "passed" : "locked",
    btc_open: live.btcOpen ?? row.btc_open,
    btc_open_source: live.btcOpenSource ?? row.btc_open_source,
    poly_up: live.poly?.up ?? row.poly_up,
    poly_down: live.poly?.down ?? row.poly_down,
    entry_up: wantsTrade ? live.poly?.up ?? null : null,
    entry_down: wantsTrade ? live.poly?.down ?? null : null,
    ensemble_call: call,
    skip_reason: skipReason,
    confidence: arb?.confidence ?? 0.5,
    edge: wantsTrade ? arb.edge : null,
    model_prob: arb?.modelProb ?? null,
    stake: wantsTrade ? arb.stake : 0,
    entry_price: wantsTrade ? arb.entryPrice : null,
    shares: wantsTrade ? arb.shares : 0,
    generation: model.generation,
    votes_json: JSON.stringify(live.ensemble?.votes || []),
    rationale: wantsTrade
      ? arb.rationale
      : joinedLate
        ? "PASSED — JOINED AFTER 90s CUTOFF."
        : "PASSED (90s CUTOFF).",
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

  const call = row.ensemble_call || "PASS";
  const pnl = paperPnl(call, outcome, row.stake || 0, row.shares || 0);
  const isCorrect = call === "UP" || call === "DOWN" ? (call === outcome ? 1 : 0) : null;
  if ((call === "UP" || call === "DOWN") && row.status === "locked") {
    bankroll += pnl;
    setSetting("bankroll", bankroll.toFixed(4));
    insertEquity("live", bankroll, bankroll - model.thresholds.startingBankroll);
  }

  const votes = row.votes_json ? JSON.parse(row.votes_json) : [];
  for (const vote of votes) {
    const mapped = vote.id === "arbiter" ? (vote.call === "UP" || vote.call === "DOWN" ? vote.call : "SKIP") : vote.vote;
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
  const passed = rows.filter((r) => r.ensemble_call === "PASS" || r.status === "passed");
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
    passed: passed.length,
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

    const nextThresholds = { ...model.thresholds, entrySeconds: PASS_AT_SECONDS };
    const live = computeModeStats("live");
    const focus = live.traded >= 12 ? live : computeModeStats("backtest");
    if (focus.pnl != null && focus.traded >= 12) {
      const nextMax = focus.pnl < 0 ? (nextThresholds.maxStakePct || 0.02) * 0.9 : (nextThresholds.maxStakePct || 0.02) * 1.05;
      nextThresholds.maxStakePct = Math.max(0.008, Math.min(0.015, nextMax));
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
          policy: model.meta.policy || model.policy || null,
          probSource: model.meta.probSource || null,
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

export async function runWalkForward({ hours = 168 } = {}) {
  if (state.backtest.running) return { ok: false, message: "Backtest already running" };
  state.backtest = { running: true, progress: 0.02, message: "Fetching 7-day Polymarket and BTC history", error: null };
  try {
    applySettingsToModel();
    const modelBase = {
      generation: model.generation,
      weights: { ...DEFAULT_WEIGHTS },
      thresholds: {
        ...DEFAULT_THRESHOLDS,
        startingBankroll: model.thresholds.startingBankroll,
        maxStakePct: Math.min(model.thresholds.maxStakePct || DEFAULT_POLICY.maxStakePct, 0.015),
        kellyFraction: model.thresholds.kellyFraction || DEFAULT_POLICY.kellyFraction,
      },
      policy: { ...DEFAULT_POLICY },
      meta: { temperature: 1 },
    };
    const result = await runSniperWalkForward({
      hours,
      modelBase,
      onProgress: (progress, message) => {
        state.backtest.progress = progress;
        state.backtest.message = message;
      },
    });
    clearMode("backtest");
    resetBotStats("backtest");
    insertEquity("backtest", modelBase.thresholds.startingBankroll, 0);
    let bank = modelBase.thresholds.startingBankroll;
    const persisted = [...result.rows].sort((a, b) => a.windowStart - b.windowStart);
    for (const row of persisted) {
      const traded = row.call === "UP" || row.call === "DOWN";
      const pnl = traded ? paperPnl(row.call, row.outcome, row.stake, row.shares) : 0;
      if (traded) bank += pnl;
      upsertWindow({
        mode: "backtest",
        window_start: row.windowStart,
        slug: slugFor(row.windowStart),
        title: row.title || slugFor(row.windowStart),
        polymarket_url: eventUrl(row.windowStart),
        status: "resolved",
        btc_open: row.open,
        btc_close: row.close,
        btc_open_source: "polymarket-chainlink-priceToBeat",
        btc_close_source: "coinbase-1m-close",
        spot_outcome: row.spotOutcome,
        poly_outcome: row.polyOutcome,
        outcome: row.outcome,
        actual_outcome: row.outcome,
        is_correct: traded ? (row.call === row.outcome ? 1 : 0) : null,
        outcome_source: row.outcomeSource,
        resolution_source: row.resolutionSource,
        conviction_tier: row.convictionTier,
        outcomes_agree: row.polyOutcome && row.spotOutcome ? (row.polyOutcome === row.spotOutcome ? 1 : 0) : null,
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
        generation: modelBase.generation + 1,
        votes_json: JSON.stringify(row.votes),
        rationale: row.rationale,
        locked_at: (row.windowStart + (row.entrySeconds || PASS_AT_SECONDS)) * 1000,
        resolved_at: (row.windowStart + 300) * 1000,
        created_at: Date.now(),
      });
      for (const vote of row.votes || []) {
        const mapped = vote.id === "arbiter" ? (vote.call === "UP" || vote.call === "DOWN" ? vote.call : "SKIP") : vote.vote;
        recordBotResult("backtest", vote.id, mapped, row.outcome, vote.probability);
      }
      insertEquity("backtest", bank, bank - modelBase.thresholds.startingBankroll);
      if (persisted.indexOf(row) % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    model = {
      generation: model.generation + 1,
      weights: skillWeights({ strike: 1, trajectory: 0.4, smartmoney: 0.3, crossvenue: 0.3, volregime: 0.3 }),
      thresholds: {
        ...modelBase.thresholds,
        policy: result.policy,
        maxStakePct: result.policy.maxStakePct,
        kellyFraction: result.policy.kellyFraction,
      },
      policy: result.policy,
      meta: {
        temperature: result.temperature,
        calibration: "temperature",
        policy: result.policy,
        probSource: result.probSource,
      },
    };
    saveModel(model);
    setMeta("backtestHours", 168);
    setMeta("backtestCompletedAt", Date.now());
    setMeta("backtestRules", BACKTEST_RULES);
    setMeta("backtestSource", result.summary.candleSource);
    setMeta("backtestSummary", JSON.stringify(result.summary));
    insertTuning({
      mode: "backtest",
      generation: model.generation,
      ts: Date.now(),
      reason: "TWAP sniper gates tuned on validation only; untouched test scored once",
      diff_json: JSON.stringify({ policy: result.policy, temperature: result.temperature }),
      before_accuracy: result.summary.train.accuracy,
      after_accuracy: result.summary.test.accuracy,
      before_pnl: result.summary.train.pnl,
      after_pnl: result.summary.test.pnl,
      before_json: JSON.stringify(result.summary.train),
      after_json: JSON.stringify(result.summary.test),
    });
    state.backtest = {
      running: false,
      progress: 1,
      message: `Walk-forward complete · ${persisted.length} windows`,
      error: null,
    };
    return { ok: true, summary: result.summary };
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
  const call = row.ensemble_call || "PASS";
  const oldPnl = row.pnl || 0;
  const pnl = paperPnl(call, outcome, row.stake || 0, row.shares || 0);
  if ((call === "UP" || call === "DOWN") && row.status === "resolved") {
    bankroll += pnl - oldPnl;
    setSetting("bankroll", bankroll.toFixed(4));
    insertEquity("live", bankroll, bankroll - model.thresholds.startingBankroll);
  }
  upsertWindow({
    ...row,
    poly_outcome: outcome,
    outcome,
    actual_outcome: outcome,
    is_correct: call === "UP" || call === "DOWN" ? (call === outcome ? 1 : 0) : null,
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
      const createdSec = Math.floor((row.created_at || 0) / 1000);
      const joinedLate = createdSec > row.window_start + PASS_AT_SECONDS;
      upsertWindow({
        ...row,
        status: "passed",
        ensemble_call: "PASS",
        skip_reason: joinedLate ? "joined after 90s cutoff" : row.skip_reason || "coin flip protected",
        rationale: joinedLate ? "PASSED — JOINED AFTER 90s CUTOFF." : "PASSED (90s CUTOFF).",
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

function armCutoff(windowStart) {
  if (cutoffArmedFor === windowStart) return;
  cutoffArmedFor = windowStart;
  if (cutoffTimer) clearTimeout(cutoffTimer);
  const delay = (windowStart + PASS_AT_SECONDS) * 1000 - Date.now();
  cutoffTimer = setTimeout(() => {
    const live = state.live;
    if (!live || live.windowStart !== windowStart) return;
    lockPrediction(live).catch(() => {});
  }, Math.max(0, delay));
}

export function startLoop() {
  if (loopTimer) return;
  tick();
  loopTimer = setInterval(tick, 1000);
  setInterval(() => {
    const live = state.live;
    if (!live || live.windowStart !== windowStartUnix()) return;
    armCutoff(live.windowStart);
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
    passAtSeconds: PASS_AT_SECONDS,
    sniperStatus: sniperLabel(row, elapsed),
    signalOpenSeconds: SIGNAL_OPEN_SECONDS,
    signalCutoffSeconds: PASS_AT_SECONDS,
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
    if (n > 0 && n <= 0.015) {
      setSetting("maxStakePct", n);
      model.thresholds.maxStakePct = n;
    }
  }
  if (body.kellyFraction != null) {
    const n = Number(body.kellyFraction);
    if (n >= 0.15 && n <= 0.25) {
      setSetting("kellyFraction", n);
      model.thresholds.kellyFraction = n;
    }
  }
  model.thresholds.entrySeconds = PASS_AT_SECONDS;
  setSetting("entrySeconds", PASS_AT_SECONDS);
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
    runWalkForward({ hours: 168 }).catch((err) => {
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
