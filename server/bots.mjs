import {
  autocorrelation,
  clamp,
  efficiencyRatio,
  ema,
  ewmaSigma,
  last,
  logReturns,
  mean,
  parkinsonVol,
  rsi,
  vwap,
  wickRatios,
} from "./indicators.mjs";
import { bookImbalance, tradeFlow } from "./feeds.mjs";
import { convictionTier, digitalFairValue, featureVector, predictMeta } from "./quant.mjs";

export const SPECIALISTS = [
  { id: "momentum", name: "MomentumBot", role: "Multi-Timeframe Micro-Trend & Drift" },
  { id: "orderflow", name: "OrderflowBot", role: "Multi-Exchange Lead-Lag & Spot Flow" },
  { id: "reversion", name: "ReversionBot", role: "Volatility-Normalized Exhaustion Filter" },
  { id: "regime", name: "RegimeBot", role: "Vol, Efficiency & Drift-Persistence" },
  { id: "polyedge", name: "BinaryPricingBot", role: "Digital Fair Value & CLOB Smart Money" },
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

function voteFromProb(probability, deadband = 0.02) {
  if (probability > 0.5 + deadband) return "UP";
  if (probability < 0.5 - deadband) return "DOWN";
  return probability >= 0.5 ? "UP" : "DOWN";
}

function zScore(value, scale) {
  const den = Math.max(Math.abs(scale) || 0, 1e-8);
  return clamp(value / den, -4, 4);
}

function horizonReturn(closes, bars) {
  if (closes.length < bars + 1) return 0;
  const prev = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  if (!(prev > 0) || !(now > 0)) return 0;
  return Math.log(now / prev);
}

function pathPrices(ctx) {
  const candles = ctx.candles1m || [];
  const windowStart = ctx.windowStart;
  const first = windowStart != null ? candles.find((c) => c.t === windowStart) : null;
  const p0 = ctx.path?.p0 ?? ctx.strike ?? first?.o ?? null;
  const p60 = ctx.path?.p60 ?? first?.c ?? null;
  const p30 = ctx.path?.p30 ?? null;
  const p90 = ctx.path?.p90 ?? ctx.spot ?? p60 ?? p0;
  return { p0, p30, p60, p90 };
}

function sigma1m(ctx) {
  const closes = (ctx.candles1m || []).map((c) => c.c);
  return ewmaSigma(logReturns(closes).slice(-90), 0.94);
}

function mu1m(ctx) {
  const closes = (ctx.candles1m || []).map((c) => c.c);
  const rets = logReturns(closes).slice(-30);
  if (rets.length < 10) return 0;
  const sigma = sigma1m(ctx);
  return clamp(mean(rets) * 0.25, -0.15 * sigma, 0.15 * sigma);
}

export function momentumBot(ctx, weight) {
  const meta = SPECIALISTS[0];
  const closes = (ctx.candles1m || []).map((c) => c.c);
  if (closes.length < 16) {
    return pack(meta, "UP", 0.5, 0.08, weight, "Momentum sample is short; probability stays near 50%.", {
      candles: closes.length,
    });
  }
  const sigma = sigma1m(ctx);
  const { p0, p30, p60, p90 } = pathPrices(ctx);
  const intra = p0 > 0 && p90 > 0 ? Math.log(p90 / p0) : 0;
  const intraMoveZ = zScore(intra, sigma * Math.sqrt(1.5));
  let accel = 0;
  if (p30 > 0 && p60 > 0 && p90 > 0) {
    accel = Math.log(p90 / p60) - Math.log(p60 / p30);
  } else if (p0 > 0 && p60 > 0 && closes.length >= 2) {
    const prior = Math.log(closes[closes.length - 1] / closes[closes.length - 2]);
    accel = Math.log(p60 / p0) - prior;
  }
  const accelZ = zScore(accel, sigma);
  const mom1z = zScore(horizonReturn(closes, 1), sigma);
  const mom3z = zScore(horizonReturn(closes, 3), sigma * Math.sqrt(3));
  const mom5z = zScore(horizonReturn(closes, 5), sigma * Math.sqrt(5));
  const mom15z = zScore(horizonReturn(closes, 15), sigma * Math.sqrt(15));
  const e8 = ema(closes, 8);
  const slope = e8.length > 3 ? (e8[e8.length - 1] - e8[e8.length - 4]) / e8[e8.length - 4] : 0;
  const slopeZ = zScore(slope, sigma);
  const vw = vwap((ctx.candles1m || []).slice(-30));
  const px = ctx.spot ?? last(closes);
  const vwapZ = vw && px ? zScore(Math.log(px / vw), sigma * Math.sqrt(8)) : 0;
  const score =
    0.28 * intraMoveZ +
    0.16 * accelZ +
    0.12 * mom1z +
    0.12 * mom3z +
    0.1 * mom5z +
    0.08 * mom15z +
    0.08 * slopeZ +
    0.06 * vwapZ;
  const probability = clamp(1 / (1 + Math.exp(-score * 0.85)), 0.02, 0.98);
  const vote = voteFromProb(probability);
  const confidence = clamp(Math.abs(probability - 0.5) * 1.8, 0.08, 0.95);
  const rationale = `${vote}: intra-window z ${intraMoveZ.toFixed(2)}, last-30s acceleration z ${accelZ.toFixed(2)}, 1/3/5/15m z ${mom1z.toFixed(2)}/${mom3z.toFixed(2)}/${mom5z.toFixed(2)}/${mom15z.toFixed(2)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    intraMoveZ,
    accelZ,
    mom1z,
    mom3z,
    mom5z,
    mom15z,
    slopeZ,
    vwapZ,
    sigma1m: sigma,
    p0,
    p30,
    p60,
    p90,
    score,
  });
}

export function orderflowBot(ctx, weight) {
  const meta = SPECIALISTS[1];
  const venues = ctx.venues || [];
  const imbalances = venues.map((v) => v.imbalance).filter((v) => Number.isFinite(v));
  const venueImb = imbalances.length ? imbalances.reduce((a, b) => a + b, 0) / imbalances.length : bookImbalance(ctx.book, 10);
  const flow = tradeFlow(ctx.trades);
  const leadLag = Number.isFinite(ctx.leadLag) ? ctx.leadLag : 0;
  const vols = (ctx.candles1m || []).slice(-20).map((c) => c.v || 0);
  const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
  const cvdNorm = avgVol && flow.volume ? flow.delta / Math.max(avgVol * (ctx.spot || 1), 1e-6) : flow.imbalance;
  const hasLive = Boolean(ctx.book?.bids?.length || ctx.trades?.length || venues.length);
  let score = 0;
  if (hasLive) {
    score += clamp(venueImb * 1.15, -0.7, 0.7);
    score += clamp((flow.imbalance || 0) * 0.9, -0.55, 0.55);
    score += clamp(leadLag * 180, -0.35, 0.35);
    score += clamp(cvdNorm * 0.15, -0.2, 0.2);
  } else {
    const closes = (ctx.candles1m || []).map((c) => c.c);
    const sigma = sigma1m(ctx);
    score = clamp(zScore(horizonReturn(closes, 2), sigma * Math.sqrt(2)) * 0.18, -0.35, 0.35);
  }
  const probability = clamp(1 / (1 + Math.exp(-score * 1.35)), 0.02, 0.98);
  const vote = voteFromProb(probability, 0.015);
  const confidence = clamp(0.12 + Math.abs(score), 0.08, 0.92);
  const rationale = hasLive
    ? `${vote}: cross-venue book imbalance ${(venueImb * 100).toFixed(1)}%, CVD ${(flow.imbalance * 100).toFixed(1)}%, lead-lag ${(leadLag * 10000).toFixed(2)} bps across ${venues.length || 1} venues.`
    : `${vote}: live books unavailable, using a weak candle-flow proxy with score ${score.toFixed(2)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    bookImbalance: venueImb,
    flowImbalance: flow.imbalance,
    cvdDelta: flow.delta,
    leadLag,
    venues: venues.length,
    score,
    hasLive,
  });
}

export function reversionBot(ctx, weight) {
  const meta = SPECIALISTS[2];
  const closes = (ctx.candles1m || []).map((c) => c.c);
  if (closes.length < 16) {
    return pack(meta, "UP", 0.5, 0.08, weight, "Reversion sample is short; no fade.", { score: 0 });
  }
  const sigma = sigma1m(ctx);
  const { p0, p90 } = pathPrices(ctx);
  const intra = p0 > 0 && p90 > 0 ? Math.log(p90 / p0) : 0;
  const z = zScore(intra, sigma * Math.sqrt(1.5));
  const r = rsi(closes, 7);
  const wick = wickRatios(ctx.candles1m[ctx.candles1m.length - 1]);
  const rejectionUp = wick.upper > 0.55 && wick.body < 0.38;
  const rejectionDown = wick.lower > 0.55 && wick.body < 0.38;
  const extremeUp = z > 2 && r >= 72 && rejectionUp;
  const extremeDown = z < -2 && r <= 28 && rejectionDown;
  let score = 0;
  let mode = "continuation";
  if (extremeUp) {
    score = -clamp((z - 1.4) * 0.22 + (r - 70) / 80, 0.12, 0.55);
    mode = "fade-up-exhaustion";
  } else if (extremeDown) {
    score = clamp((-z - 1.4) * 0.22 + (30 - r) / 80, 0.12, 0.55);
    mode = "fade-down-exhaustion";
  } else {
    score = clamp(z * 0.16, -0.28, 0.28);
    mode = "continuation-filter";
  }
  const probability = clamp(1 / (1 + Math.exp(-score * 2.1)), 0.02, 0.98);
  const vote = voteFromProb(probability, 0.015);
  const confidence = clamp(0.1 + Math.abs(score), 0.08, 0.9);
  const rationale =
    mode === "continuation-filter"
      ? `${vote}: move z ${z.toFixed(2)} is not an exhaustion extreme, so the filter stays with continuation.`
      : `${vote}: ${mode} with z ${z.toFixed(2)}, RSI ${r.toFixed(1)}, wick ${rejectionUp ? "upper" : "lower"} rejection.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    z,
    rsi: r,
    upperWick: wick.upper,
    lowerWick: wick.lower,
    mode,
    score,
  });
}

export function regimeBot(ctx, weight) {
  const meta = SPECIALISTS[3];
  const candles = ctx.candles1m || [];
  const closes = candles.map((c) => c.c);
  if (candles.length < 20) {
    return pack(meta, "UP", 0.5, 0.08, weight, "Regime sample is short.", {
      efficiency: 0,
      autocorr: 0,
      regime: "unknown",
    });
  }
  const returns = logReturns(closes);
  const sigma = ewmaSigma(returns.slice(-90), 0.94);
  const park = parkinsonVol(candles, 20);
  const er = efficiencyRatio(closes, 20);
  const ac = autocorrelation(returns.slice(-40), 1);
  const drift = horizonReturn(closes, 8);
  const driftZ = zScore(drift, sigma * Math.sqrt(8));
  let regime = "digital";
  let trustMomentum = 0.45;
  let trustReversion = 0.25;
  let trustDigital = 0.7;
  if (er >= 0.32 && ac > 0.05) {
    regime = "trend";
    trustMomentum = 0.8;
    trustReversion = 0.15;
    trustDigital = 0.65;
  } else if (er < 0.18 || ac < -0.08) {
    regime = "chop";
    trustMomentum = 0.25;
    trustReversion = 0.55;
    trustDigital = 0.75;
  }
  const signed = regime === "chop" ? driftZ * 0.15 : driftZ * (0.35 + 0.4 * er);
  const probability = clamp(1 / (1 + Math.exp(-signed * 0.7)), 0.02, 0.98);
  const vote = voteFromProb(probability, 0.015);
  const confidence = clamp(0.2 + er * 0.5 + Math.abs(ac) * 0.2, 0.1, 0.9);
  const rationale = `${vote}: ${regime} regime, efficiency ${er.toFixed(2)}, return autocorr ${ac.toFixed(2)}, EWMA vol ${(sigma * 100).toFixed(3)}%.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    ewmaVol: sigma,
    parkinson: park,
    efficiency: er,
    autocorr: ac,
    driftZ,
    regime,
    trustMomentum,
    trustReversion,
    trustDigital,
    score: signed,
  });
}

export function fairUpProbability({ spot, strike, secondsLeft, atrPct, sigma1m }) {
  const sigma = sigma1m || Math.max(atrPct || 0.0004, 0.0002);
  return digitalFairValue({ spot, strike, sigma1m: sigma, secondsLeft: secondsLeft ?? 210 }).fairUp;
}

export function polyEdgeBot(ctx, weight) {
  const meta = SPECIALISTS[4];
  const sigma = sigma1m(ctx);
  const { p90 } = pathPrices(ctx);
  const spot = ctx.spot ?? p90;
  const fair = digitalFairValue({
    spot,
    strike: ctx.strike,
    sigma1m: sigma,
    mu1m: mu1m(ctx),
    secondsLeft: ctx.secondsLeft ?? 210,
  });
  const up = ctx.polyUp;
  const down = ctx.polyDown;
  const upImb = bookImbalance(ctx.upBook, 8);
  const downImb = bookImbalance(ctx.downBook, 8);
  const clobImbalance = clamp(upImb - downImb, -1, 1);
  const drift = ctx.polyUpOpen != null && up != null ? up - ctx.polyUpOpen : 0;
  const marketUp = up == null ? null : clamp(up, 0.01, 0.99);
  const marketDown = down == null ? (marketUp == null ? null : clamp(1 - marketUp, 0.01, 0.99)) : clamp(down, 0.01, 0.99);
  const evUp = marketUp == null ? null : fair.fairUp - marketUp;
  const evDown = marketDown == null ? null : 1 - fair.fairUp - marketDown;
  let probability = fair.fairUp;
  if (marketUp != null) {
    probability = clamp(0.72 * fair.fairUp + 0.18 * marketUp + 0.1 * (0.5 + clobImbalance * 0.15 + drift * 0.4), 0.02, 0.98);
  }
  const vote = voteFromProb(probability, 0.01);
  const confidence = clamp(0.15 + Math.abs(fair.zScore) * 0.18 + Math.abs(evUp || 0), 0.08, 0.95);
  const rationale =
    marketUp == null
      ? `${vote}: digital fair Up ${(fair.fairUp * 100).toFixed(1)}% from z ${fair.zScore.toFixed(2)}; Polymarket odds unavailable.`
      : `${vote}: fair Up ${(fair.fairUp * 100).toFixed(1)}% vs market ${(marketUp * 100).toFixed(1)}%, EV Up ${((evUp || 0) * 100).toFixed(1)} pts, CLOB imbalance ${(clobImbalance * 100).toFixed(1)}%, odds drift ${(drift * 100).toFixed(1)} pts, z ${fair.zScore.toFixed(2)}.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    fairUp: fair.fairUp,
    marketUp,
    marketDown,
    evUp,
    evDown,
    zScore: fair.zScore,
    d2: fair.d2,
    sigma1m: sigma,
    sigmaRemain: fair.sigmaRemain,
    tau: fair.tau,
    clobImbalance,
    clobSpread: ctx.clobSpread,
    drift,
    upBookImbalance: upImb,
    downBookImbalance: downImb,
  });
}

export function runSpecialists(ctx, weights) {
  return [
    momentumBot(ctx, weights.momentum),
    orderflowBot(ctx, weights.orderflow),
    reversionBot(ctx, weights.reversion),
    regimeBot(ctx, weights.regime),
    polyEdgeBot(ctx, weights.polyedge),
  ];
}

function specialistBlend(specialists, weights) {
  let probAcc = 0;
  let weightSum = 0;
  let upW = 0;
  let downW = 0;
  let activeW = 0;
  for (const bot of specialists) {
    const w = Math.max(0.01, weights[bot.id] ?? bot.weight ?? 0.2);
    probAcc += bot.probability * w;
    weightSum += w;
    const sideW = w * (0.45 + 0.55 * bot.confidence);
    if (bot.probability >= 0.5) upW += sideW;
    else downW += sideW;
    activeW += sideW;
  }
  return {
    specialistProb: clamp(weightSum ? probAcc / weightSum : 0.5, 0.02, 0.98),
    consensus: activeW ? Math.max(upW, downW) / activeW : 0,
    upW,
    downW,
  };
}

export function arbiterBot(ctx, specialists, weights, thresholds, bankroll, metaModel = null) {
  const blend = specialistBlend(specialists, weights);
  const poly = specialists.find((bot) => bot.id === "polyedge")?.keyMetrics || {};
  const features = featureVector(ctx, specialists);
  const metaPred = predictMeta(features, metaModel);
  const marketUp = ctx.polyUp == null ? null : clamp(ctx.polyUp, 0, 1);
  const marketDown = ctx.polyDown == null ? (marketUp == null ? null : clamp(1 - marketUp, 0, 1)) : clamp(ctx.polyDown, 0, 1);
  const fairUp = poly.fairUp ?? 0.5;
  const fallbackProb = clamp(0.62 * fairUp + 0.23 * blend.specialistProb + 0.15 * (marketUp ?? fairUp), 0.02, 0.98);
  const modelProb = metaPred ? metaPred.probUp : fallbackProb;
  const btcMissing = ctx.spot == null && ctx.strike == null;
  const oddsMissing = marketUp == null && marketDown == null;
  const reasons = [];
  let call = "SKIP";
  let side = null;
  if (ctx.marketClosed) reasons.push("Polymarket market is already closed");
  else if (oddsMissing && btcMissing) reasons.push("Polymarket odds and BTC data are both unavailable");
  else if (oddsMissing && ctx.allowMissingPrice) {
    const exactTie = Math.abs(modelProb - 0.5) < 1e-6;
    if (exactTie) side = ctx.spot != null && ctx.strike != null ? (ctx.spot >= ctx.strike ? "UP" : "DOWN") : "UP";
    else side = modelProb > 0.5 ? "UP" : "DOWN";
    call = side;
  } else {
    const exactTie = Math.abs(modelProb - 0.5) < 1e-6;
    if (exactTie) {
      if (ctx.spot != null && ctx.strike != null) side = ctx.spot >= ctx.strike ? "UP" : "DOWN";
      else side = "UP";
    } else {
      side = modelProb > 0.5 ? "UP" : "DOWN";
    }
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
  const tier = call === "SKIP" ? null : convictionTier({ sideProb, zScore: poly.zScore, consensus: blend.consensus });

  let stake = 0;
  let shares = 0;
  let sizing = "none";
  if (call !== "SKIP" && entryPrice) {
    const probe = Math.min(bankroll, Math.max(Number(thresholds.minProbeUsd ?? 10), bankroll * Number(thresholds.minProbePct ?? 0.001)));
    const maxPct = clamp(thresholds.maxStakePct ?? 0.02, 0.002, 0.05);
    const kellyFraction = clamp(thresholds.kellyFraction ?? 0.25, 0.05, 1);
    if (edge != null && edge > 0.005 && entryPrice < 0.99 && bankroll > 0) {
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
      : `${call} ${tier}-tier locked at calibrated ${(sideProb * 100).toFixed(1)}% , entry ${entryPrice == null ? "n/a" : (entryPrice * 100).toFixed(1) + "¢"}, edge ${edge == null ? "n/a" : (edge * 100).toFixed(1) + "%"}, ${sizing} stake ${stake.toFixed(2)}.`;

  return {
    id: "arbiter",
    name: "ArbiterBot",
    role: "Walk-Forward Logistic Meta-Learner",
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
      upWeight: blend.upW,
      downWeight: blend.downW,
      fairUp,
      zScore: poly.zScore ?? null,
      convictionTier: tier,
      sizing,
      features,
      metaUsed: Boolean(metaPred),
    },
    skipReason: call === "SKIP" ? reasons.join("; ") : null,
    stake,
    shares,
    entryPrice,
    edge,
    modelProb,
    convictionTier: tier,
    features,
  };
}

export function runEnsemble(ctx, model, bankroll) {
  const specialists = runSpecialists(ctx, model.weights);
  const arbiter = arbiterBot(ctx, specialists, model.weights, model.thresholds, bankroll, model.meta || null);
  return { specialists, arbiter, votes: [...specialists, arbiter] };
}
