import {
  autocorrelation,
  bollingerZ,
  clamp,
  closeLocation,
  efficiencyRatio,
  ema,
  last,
  logReturns,
  mean,
  rsi,
  settlementSigma,
  studentDf,
  vwap,
  wickRatios,
} from "./indicators.mjs";
import { bookImbalance, tradeFlow } from "./feeds.mjs";
import { convictionTier, featureVector, predictMeta, studentDigital } from "./quant.mjs";

export const SPECIALISTS = [
  { id: "strike", name: "StrikeOracleBot", role: "Binary Settlement & Heavy-Tail Pricing" },
  { id: "trajectory", name: "MicroTrajectoryBot", role: "Intra-Window Path & Multi-Horizon Drift" },
  { id: "smartmoney", name: "SmartMoneyBot", role: "Polymarket CLOB & Implied Odds" },
  { id: "crossvenue", name: "CrossVenueFlowBot", role: "Multi-Exchange Lead-Lag & Volume Flow" },
  { id: "volregime", name: "VolatilityRegimeBot", role: "Regime, Autocorrelation & Breakout" },
];

function pack(meta, vote, probability, confidence, weight, rationale, keyMetrics) {
  return {
    id: meta.id,
    name: meta.name,
    role: meta.role,
    vote,
    probability: clamp(probability, 0.01, 0.99),
    confidence: clamp(confidence, 0, 1),
    weight,
    rationale,
    keyMetrics,
  };
}

function voteFromProb(probability) {
  return probability >= 0.5 ? "UP" : "DOWN";
}

function zNorm(value, scale) {
  return clamp(value / Math.max(Math.abs(scale) || 0, 1e-8), -4, 4);
}

function horizonReturn(closes, bars) {
  if (closes.length < bars + 1) return 0;
  const prev = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  if (!(prev > 0) || !(now > 0)) return 0;
  return Math.log(now / prev);
}

function marketState(ctx) {
  const candles = ctx.candles1m || [];
  const closes = candles.map((c) => c.c);
  const returns = logReturns(closes);
  const sigma = settlementSigma(candles);
  const df = studentDf(returns.slice(-120));
  const windowStart = ctx.windowStart;
  const first = windowStart != null ? candles.find((c) => c.t === windowStart) : null;
  const p0 = ctx.path?.p0 ?? ctx.strike ?? first?.o ?? null;
  const p30 = ctx.path?.p30 ?? null;
  const p60 = ctx.path?.p60 ?? first?.c ?? null;
  const p90 = ctx.path?.p90 ?? ctx.spot ?? p60 ?? p0;
  const secondsLeft = ctx.secondsLeft ?? 210;
  return { candles, closes, returns, sigma, df, p0, p30, p60, p90, secondsLeft };
}

function strikeZ(price, strike, sigma, elapsedSec) {
  if (!(price > 0) || !(strike > 0)) return 0;
  const minutes = Math.max(elapsedSec, 1) / 60;
  return Math.log(price / strike) / (Math.max(sigma, 1e-6) * Math.sqrt(minutes));
}

function depthImbalance(book, levels = 8) {
  if (!book) return 0;
  const mid = book.mid ?? (book.bestBid != null && book.bestAsk != null ? (book.bestBid + book.bestAsk) / 2 : null);
  const weighted = (side) =>
    (side || []).slice(0, levels).reduce((sum, lvl) => {
      const dist = mid != null ? Math.abs((lvl.price ?? 0) - mid) : 0;
      return sum + (lvl.size || 0) / (1 + dist * 25);
    }, 0);
  const bid = weighted(book.bids);
  const ask = weighted(book.asks);
  const tot = bid + ask;
  return tot ? (bid - ask) / tot : bookImbalance(book, levels);
}

export function strikeOracleBot(ctx, weight) {
  const meta = SPECIALISTS[0];
  const state = marketState(ctx);
  const spot = ctx.spot ?? state.p90;
  const priced = studentDigital({
    spot,
    strike: ctx.strike ?? state.p0,
    sigma1m: state.sigma,
    df: state.df,
    mu1m: 0,
    secondsLeft: state.secondsLeft,
  });
  const z30 = state.p30 ? strikeZ(state.p30, state.p0, state.sigma, 30) : null;
  const z60 = state.p60 ? strikeZ(state.p60, state.p0, state.sigma, 60) : null;
  const z90 = strikeZ(spot, state.p0 ?? ctx.strike, state.sigma, 90);
  let stability = 0;
  if (z30 != null && z60 != null) stability = (z90 - z60) + 0.5 * (z60 - z30);
  else if (z60 != null) stability = z90 - z60;
  const adjustedZ = priced.zScore + clamp(stability, -0.8, 0.8) * 0.18;
  const probability = clamp(studentDigital({
    spot: (state.p0 ?? ctx.strike) * Math.exp(adjustedZ * (priced.sigmaRemain || state.sigma * Math.sqrt(3.5))),
    strike: state.p0 ?? ctx.strike,
    sigma1m: state.sigma,
    df: state.df,
    secondsLeft: state.secondsLeft,
  }).fairUp, 0.02, 0.98);
  const vote = voteFromProb(probability);
  const confidence = clamp(Math.abs(probability - 0.5) * 1.7, 0.08, 0.95);
  const rationale = `${vote}: Student-t digital ${(probability * 100).toFixed(1)}% from z90 ${z90.toFixed(2)}, path stability ${stability.toFixed(2)}, GK+EWMA vol ${(state.sigma * 100).toFixed(3)}%, df ${state.df.toFixed(1)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    fairUp: probability,
    z90,
    z60,
    z30,
    stability,
    sigma1m: state.sigma,
    df: state.df,
    sigmaRemain: priced.sigmaRemain,
    tau: state.secondsLeft / 300,
  });
}

export function microTrajectoryBot(ctx, weight) {
  const meta = SPECIALISTS[1];
  const state = marketState(ctx);
  if (state.closes.length < 32 || !(state.p0 > 0) || !(state.p90 > 0)) {
    return pack(meta, "UP", 0.5, 0.08, weight, "Trajectory sample is short; probability stays near the strike.", { z90: 0 });
  }
  const z90 = strikeZ(state.p90, state.p0, state.sigma, 90);
  const v1 = state.p30 > 0 ? Math.log(state.p30 / state.p0) : Math.log(state.p60 / state.p0) * 0.5;
  const v2 = state.p30 > 0 && state.p60 > 0 ? Math.log(state.p60 / state.p30) : Math.log(state.p60 / state.p0) * 0.5;
  const v3 = state.p60 > 0 ? Math.log(state.p90 / state.p60) : 0;
  const push = Math.sign(z90 || 1);
  const continuing = push * v3 > 0 && Math.abs(v3) >= Math.abs(v2) * 0.65;
  const fading = push * v3 < 0;
  const accelZ = zNorm(v3 - v2, state.sigma);
  const mom = [1, 3, 5, 15, 30].map((bars) => zNorm(horizonReturn(state.closes, bars), state.sigma * Math.sqrt(bars)));
  const e8 = ema(state.closes, 8);
  const e21 = ema(state.closes, 21);
  const slope8 = e8.length > 3 ? (e8.at(-1) - e8.at(-4)) / e8.at(-4) : 0;
  const slope21 = e21.length > 4 ? (e21.at(-1) - e21.at(-5)) / e21.at(-5) : 0;
  const aligned = Math.sign(slope8) === Math.sign(slope21) && Math.sign(slope8) === Math.sign(z90 || slope8) ? 1 : 0;
  const vw = vwap(state.candles.slice(-30));
  const vwapZ = vw > 0 ? zNorm(Math.log((ctx.spot ?? state.p90) / vw), state.sigma * Math.sqrt(8)) : 0;
  const drift =
    0.22 * mom[0] +
    0.18 * mom[1] +
    0.14 * mom[2] +
    0.1 * mom[3] +
    0.08 * mom[4] +
    0.1 * accelZ +
    0.08 * (aligned ? Math.sign(z90) : 0) +
    0.1 * vwapZ;
  let z = z90 + clamp(drift, -1.1, 1.1) * 0.22;
  if (continuing) z += push * 0.08;
  if (fading) z -= push * 0.12;
  const priced = studentDigital({
    spot: state.p0 * Math.exp(z * state.sigma * Math.sqrt(1.5)),
    strike: state.p0,
    sigma1m: state.sigma,
    df: state.df,
    secondsLeft: state.secondsLeft,
  });
  const probability = priced.fairUp;
  const vote = voteFromProb(probability);
  const confidence = clamp(0.12 + Math.abs(probability - 0.5) * 1.5, 0.08, 0.94);
  const pathWord = fading ? "fading back toward the strike" : continuing ? "pushing further from the strike" : "holding its strike distance";
  const rationale = `${vote}: path is ${pathWord}; 0-30/30-60/60-90 velocity z ${zNorm(v1, state.sigma).toFixed(2)}/${zNorm(v2, state.sigma).toFixed(2)}/${zNorm(v3, state.sigma).toFixed(2)}, VWAP z ${vwapZ.toFixed(2)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    z90,
    v1,
    v2,
    v3,
    accelZ,
    mom1z: mom[0],
    mom3z: mom[1],
    mom5z: mom[2],
    mom15z: mom[3],
    mom30z: mom[4],
    vwapZ,
    aligned,
    continuing,
    fading,
    fairUp: probability,
  });
}

export function smartMoneyBot(ctx, weight) {
  const meta = SPECIALISTS[2];
  const state = marketState(ctx);
  const fair = studentDigital({
    spot: ctx.spot ?? state.p90,
    strike: ctx.strike ?? state.p0,
    sigma1m: state.sigma,
    df: state.df,
    secondsLeft: state.secondsLeft,
  });
  const up = ctx.polyUp;
  const down = ctx.polyDown;
  const marketUp = up == null ? null : clamp(up, 0.01, 0.99);
  const marketDown = down == null ? (marketUp == null ? null : clamp(1 - marketUp, 0.01, 0.99)) : clamp(down, 0.01, 0.99);
  const upImb = depthImbalance(ctx.upBook, 8);
  const downImb = depthImbalance(ctx.downBook, 8);
  const topUp = bookImbalance(ctx.upBook, 1);
  const clobImbalance = clamp(upImb - downImb, -1, 1);
  const drift = ctx.polyUpOpen != null && marketUp != null ? marketUp - ctx.polyUpOpen : 0;
  const spread = ctx.clobSpread ?? ctx.upBook?.spread ?? null;
  const divergence = marketUp == null ? 0 : marketUp - fair.fairUp;
  const evUp = marketUp == null ? null : fair.fairUp - marketUp;
  const evDown = marketDown == null ? null : 1 - fair.fairUp - marketDown;
  let probability = fair.fairUp;
  if (marketUp != null) {
    const flowTilt = clamp(clobImbalance * 0.08 + topUp * 0.04 + drift * 0.35, -0.12, 0.12);
    probability = clamp(0.62 * fair.fairUp + 0.38 * marketUp + flowTilt, 0.02, 0.98);
  }
  const vote = voteFromProb(probability);
  const confidence = clamp(0.14 + Math.abs(fair.zScore) * 0.16 + Math.abs(divergence) * 0.4, 0.08, 0.95);
  const rationale =
    marketUp == null
      ? `${vote}: Polymarket odds unavailable, so smart-money probability stays at spot fair value ${(fair.fairUp * 100).toFixed(1)}%.`
      : `${vote}: market Up ${(marketUp * 100).toFixed(1)}% vs fair ${(fair.fairUp * 100).toFixed(1)}%, divergence ${(divergence * 100).toFixed(1)} pts, CLOB imbalance ${(clobImbalance * 100).toFixed(1)}%, odds drift ${(drift * 100).toFixed(1)} pts, EV Up ${((evUp || 0) * 100).toFixed(1)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    fairUp: fair.fairUp,
    marketUp,
    marketDown,
    evUp,
    evDown,
    divergence,
    clobImbalance,
    topUp,
    drift,
    spread,
    z90: fair.zScore,
  });
}

function volumeFlow(candles) {
  const slice = (candles || []).slice(-20);
  let signed = 0;
  let vol = 0;
  let clvVol = 0;
  for (const c of slice) {
    const v = Math.max(c.v || 0, 0);
    const clv = closeLocation(c);
    clvVol += clv * v;
    signed += (c.c >= c.o ? 1 : -1) * v;
    vol += v;
  }
  return {
    clv: vol ? clvVol / vol : 0,
    signed: vol ? signed / vol : 0,
    volume: vol,
  };
}

export function crossVenueFlowBot(ctx, weight) {
  const meta = SPECIALISTS[3];
  const state = marketState(ctx);
  const z90 = strikeZ(ctx.spot ?? state.p90, ctx.strike ?? state.p0, state.sigma, 90);
  const flow = volumeFlow(state.candles);
  const live = Boolean(ctx.venues?.length || ctx.book?.bids?.length || ctx.trades?.length);
  const venueImb = (ctx.venues || []).map((v) => v.imbalance).filter((v) => Number.isFinite(v));
  const bookPressure = venueImb.length ? mean(venueImb) : bookImbalance(ctx.book, 10);
  const trades = tradeFlow(ctx.trades);
  const leadLag = Number.isFinite(ctx.leadLag) ? ctx.leadLag : 0;
  const liveScore = live
    ? clamp(bookPressure * 0.45 + (trades.imbalance || 0) * 0.35 + clamp(leadLag * 220, -0.4, 0.4), -0.8, 0.8)
    : 0;
  const histScore = clamp(flow.clv * 0.55 + flow.signed * 0.45, -1, 1);
  const flowScore = live ? 0.55 * histScore + 0.45 * liveScore : histScore;
  const z = z90 + flowScore * 0.28;
  const priced = studentDigital({
    spot: (ctx.strike ?? state.p0) * Math.exp(z * state.sigma * Math.sqrt(1.5)),
    strike: ctx.strike ?? state.p0,
    sigma1m: state.sigma,
    df: state.df,
    secondsLeft: state.secondsLeft,
  });
  const probability = priced.fairUp;
  const vote = voteFromProb(probability);
  const confidence = clamp(0.12 + Math.abs(probability - 0.5) * 1.45 + Math.abs(flowScore) * 0.15, 0.08, 0.93);
  const rationale = live
    ? `${vote}: strike z ${z90.toFixed(2)} with CLV ${flow.clv.toFixed(2)}, book pressure ${(bookPressure * 100).toFixed(1)}%, CVD ${(trades.imbalance * 100).toFixed(1)}%, lead-lag ${(leadLag * 10000).toFixed(2)} bps across ${ctx.venues?.length || 1} venues.`
    : `${vote}: strike-anchored volume flow, CLV ${flow.clv.toFixed(2)}, signed volume ${flow.signed.toFixed(2)}, z90 ${z90.toFixed(2)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    z90,
    clv: flow.clv,
    signedVolume: flow.signed,
    bookPressure,
    cvd: trades.imbalance,
    leadLag,
    flowScore,
    live,
    fairUp: probability,
  });
}

export function volatilityRegimeBot(ctx, weight) {
  const meta = SPECIALISTS[4];
  const state = marketState(ctx);
  const candles5 = ctx.candles5m || [];
  const rets5 = logReturns(candles5.map((c) => c.c));
  const ac = autocorrelation((rets5.length >= 8 ? rets5 : state.returns).slice(-36), 1);
  const er = efficiencyRatio(state.closes, 20);
  const sigma5 = settlementSigma(state.candles.slice(-5));
  const sigma60 = settlementSigma(state.candles.slice(-60));
  const volRatio = sigma60 > 0 ? sigma5 / sigma60 : 1;
  const bb = bollingerZ(state.closes, 20);
  const r = rsi(state.closes, 7);
  const wick = wickRatios(state.candles.at(-1));
  const z90 = strikeZ(ctx.spot ?? state.p90, ctx.strike ?? state.p0, state.sigma, 90);
  const trendTrust = clamp(0.25 + er * 0.9 + Math.max(ac, 0) * 0.45 + (volRatio > 1.05 ? 0.08 : 0), 0.05, 0.95);
  const reversionTrust = clamp(0.2 + (1 - er) * 0.55 + Math.max(-ac, 0) * 0.5 + (volRatio < 0.9 ? 0.08 : 0), 0.05, 0.95);
  const rejectionUp = wick.upper > 0.55 && wick.body < 0.4;
  const rejectionDown = wick.lower > 0.55 && wick.body < 0.4;
  let z = z90;
  let mode = "strike";
  if (trendTrust >= 0.58 && Math.abs(z90) >= 0.35) {
    z = z90 * (1 + 0.12 * trendTrust);
    mode = "trend-continuation";
  }
  const blowoffUp = z90 > 2.2 && (r >= 72 || bb > 2) && rejectionUp && reversionTrust >= 0.5;
  const blowoffDown = z90 < -2.2 && (r <= 28 || bb < -2) && rejectionDown && reversionTrust >= 0.5;
  if (blowoffUp || blowoffDown) {
    z = z90 * 0.35;
    mode = blowoffUp ? "fade-up-blowoff" : "fade-down-blowoff";
  }
  const priced = studentDigital({
    spot: (ctx.strike ?? state.p0) * Math.exp(z * state.sigma * Math.sqrt(1.5)),
    strike: ctx.strike ?? state.p0,
    sigma1m: state.sigma,
    df: state.df,
    secondsLeft: state.secondsLeft,
  });
  const probability = priced.fairUp;
  const vote = voteFromProb(probability);
  const confidence = clamp(0.16 + Math.abs(probability - 0.5) * 1.4 + Math.abs(trendTrust - reversionTrust) * 0.2, 0.08, 0.93);
  const rationale = `${vote}: ${mode}, efficiency ${er.toFixed(2)}, autocorr ${ac.toFixed(2)}, vol ratio ${volRatio.toFixed(2)}, trend trust ${trendTrust.toFixed(2)}, reversion trust ${reversionTrust.toFixed(2)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    z90,
    efficiency: er,
    autocorr: ac,
    volRatio,
    bollingerZ: bb,
    rsi: r,
    upperWick: wick.upper,
    lowerWick: wick.lower,
    trendTrust,
    reversionTrust,
    mode,
    fairUp: probability,
  });
}

export function runSpecialists(ctx, weights) {
  return [
    strikeOracleBot(ctx, weights.strike),
    microTrajectoryBot(ctx, weights.trajectory),
    smartMoneyBot(ctx, weights.smartmoney),
    crossVenueFlowBot(ctx, weights.crossvenue),
    volatilityRegimeBot(ctx, weights.volregime),
  ];
}

function specialistBlend(specialists) {
  let upW = 0;
  let downW = 0;
  let activeW = 0;
  for (const bot of specialists) {
    const sideW = 0.45 + 0.55 * bot.confidence;
    if (bot.probability >= 0.5) upW += sideW;
    else downW += sideW;
    activeW += sideW;
  }
  return { consensus: activeW ? Math.max(upW, downW) / activeW : 0, upW, downW };
}

export function arbiterBot(ctx, specialists, weights, thresholds, bankroll, metaModel = null) {
  const blend = specialistBlend(specialists);
  const strike = specialists.find((bot) => bot.id === "strike")?.keyMetrics || {};
  const features = featureVector(ctx, specialists);
  const botProbs = Object.fromEntries(specialists.map((bot) => [bot.id, bot.probability]));
  const metaPred = predictMeta(features, metaModel, botProbs);
  const strikeProb = botProbs.strike ?? 0.5;
  const fallbackProb = clamp(
    0.72 * strikeProb + 0.28 * mean(specialists.map((bot) => bot.probability)),
    0.02,
    0.98
  );
  const modelProb = metaPred ? metaPred.probUp : fallbackProb;
  const marketUp = ctx.polyUp == null ? null : clamp(ctx.polyUp, 0, 1);
  const marketDown = ctx.polyDown == null ? (marketUp == null ? null : clamp(1 - marketUp, 0, 1)) : clamp(ctx.polyDown, 0, 1);
  const btcMissing = ctx.spot == null && ctx.strike == null;
  const oddsMissing = marketUp == null && marketDown == null;
  const reasons = [];
  let call = "SKIP";
  let side = null;
  if (ctx.marketClosed) reasons.push("Polymarket market is already closed");
  else if (oddsMissing && btcMissing) reasons.push("Polymarket odds and BTC data are both unavailable");
  else if (oddsMissing && ctx.allowMissingPrice) {
    side = Math.abs(modelProb - 0.5) < 1e-6 ? (ctx.spot >= ctx.strike ? "UP" : "DOWN") : modelProb > 0.5 ? "UP" : "DOWN";
    call = side;
  } else {
    if (Math.abs(modelProb - 0.5) < 1e-6) side = ctx.spot != null && ctx.strike != null ? (ctx.spot >= ctx.strike ? "UP" : "DOWN") : "UP";
    else side = modelProb > 0.5 ? "UP" : "DOWN";
    call = side;
  }
  const entryPrice = call === "UP" ? marketUp : call === "DOWN" ? marketDown : null;
  if (call !== "SKIP" && !ctx.allowMissingPrice && (entryPrice == null || entryPrice <= 0.01 || entryPrice >= 0.99)) {
    reasons.push(
      entryPrice == null
        ? "Chosen outcome has no executable Polymarket price"
        : `Chosen outcome price ${(entryPrice * 100).toFixed(1)}¢ is outside the executable range`
    );
    call = "SKIP";
    side = null;
  }
  const sideProb = call === "UP" ? modelProb : call === "DOWN" ? 1 - modelProb : 0.5;
  const edge = entryPrice != null && call !== "SKIP" ? sideProb - entryPrice : null;
  const confidence = clamp(sideProb, 0, 1);
  const tier = call === "SKIP" ? null : convictionTier({ sideProb });
  const coinFlip = sideProb < 0.56;

  let stake = 0;
  let shares = 0;
  let sizing = "none";
  if (call !== "SKIP" && entryPrice) {
    const probe = Math.min(bankroll, Math.max(Number(thresholds.minProbeUsd ?? 10), bankroll * Number(thresholds.minProbePct ?? 0.001)));
    const maxPct = clamp(thresholds.maxStakePct ?? 0.02, 0.002, 0.05);
    const kellyFraction = clamp(thresholds.kellyFraction ?? 0.25, 0.05, 1);
    if (edge != null && edge > 0.005 && !coinFlip && entryPrice < 0.99 && bankroll > 0) {
      const fullKelly = edge / Math.max(1 - entryPrice, 0.01);
      stake = bankroll * kellyFraction * fullKelly;
      stake = Math.min(Math.max(stake, probe), bankroll * maxPct, bankroll);
      sizing = "fractional-kelly";
    } else if (bankroll > 0) {
      stake = probe;
      sizing = "probe";
    }
    if (!(stake > 0) || !(bankroll > 0)) {
      call = "SKIP";
      reasons.push("Paper bankroll cannot fund a stake");
      stake = 0;
      shares = 0;
    } else {
      shares = stake / entryPrice;
    }
  } else if (call !== "SKIP" && ctx.allowMissingPrice) {
    sizing = "unpriced-direction";
  }

  const rationale =
    call === "SKIP"
      ? `SKIP / NO BET — ${reasons.join("; ")}.`
      : `${call} ${tier}-tier locked at calibrated ${(sideProb * 100).toFixed(1)}%, entry ${entryPrice == null ? "n/a" : `${(entryPrice * 100).toFixed(1)}¢`}, edge ${edge == null ? "n/a" : `${(edge * 100).toFixed(1)}%`}, ${sizing} stake ${stake.toFixed(2)}.`;

  return {
    id: "arbiter",
    name: "ChiefArbiterBot",
    role: "Stacked Meta-Learner, Calibration & Risk",
    vote: call === "SKIP" ? "ABSTAIN" : call,
    call,
    probability: modelProb,
    confidence,
    weight: 1,
    rationale,
    keyMetrics: {
      consensus: blend.consensus,
      modelProb,
      sideProb,
      edge,
      entryPrice,
      stake,
      shares,
      reasons,
      z90: strike.z90 ?? null,
      convictionTier: tier,
      sizing,
      features,
      botProbs,
      metaUsed: Boolean(metaPred),
      trendTrust: specialists.find((bot) => bot.id === "volregime")?.keyMetrics?.trendTrust ?? null,
      reversionTrust: specialists.find((bot) => bot.id === "volregime")?.keyMetrics?.reversionTrust ?? null,
    },
    skipReason: call === "SKIP" ? reasons.join("; ") : null,
    stake,
    shares,
    entryPrice,
    edge,
    modelProb,
    convictionTier: tier,
    features,
    botProbs,
  };
}

export function runEnsemble(ctx, model, bankroll) {
  const specialists = runSpecialists(ctx, model.weights || {});
  const arbiter = arbiterBot(ctx, specialists, model.weights || {}, model.thresholds || {}, bankroll, model.meta || null);
  return { specialists, arbiter, votes: [...specialists, arbiter] };
}
