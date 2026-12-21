import {
  atr,
  bollingerZ,
  clamp,
  efficiencyRatio,
  ema,
  last,
  logistic,
  parkinsonVol,
  roc,
  rsi,
  vwap,
  wickRatios,
} from "./indicators.mjs";
import { bookImbalance, tradeFlow } from "./feeds.mjs";

export const SPECIALISTS = [
  { id: "momentum", name: "MomentumBot", role: "Micro-Momentum & Trend Scout" },
  { id: "orderflow", name: "OrderflowBot", role: "Orderflow & Liquidity Imbalance" },
  { id: "reversion", name: "ReversionBot", role: "Mean-Reversion & Exhaustion" },
  { id: "regime", name: "RegimeBot", role: "Volatility & Regime Classifier" },
  { id: "polyedge", name: "PolyEdgeBot", role: "Polymarket Market-Implied Edge" },
];

function voteFromScore(score, deadband = 0.08) {
  if (score > deadband) return "UP";
  if (score < -deadband) return "DOWN";
  return "ABSTAIN";
}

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

export function momentumBot(ctx, weight) {
  const meta = SPECIALISTS[0];
  const closes = ctx.candles1m.map((c) => c.c);
  if (closes.length < 20) {
    return pack(meta, "ABSTAIN", 0.5, 0.1, weight, "Not enough 1-minute candles for EMA structure.", {
      candles: closes.length,
    });
  }
  const e5 = last(ema(closes, 5));
  const e13 = last(ema(closes, 13));
  const e34 = last(ema(closes, 34));
  const vw = vwap(ctx.candles1m.slice(-30));
  const px = ctx.spot ?? last(closes);
  const vwapDev = vw ? (px - vw) / vw : 0;
  const roc5 = roc(closes, 5);
  const roc15 = roc(closes, 15);
  const impulse5 = ctx.candles5m.length >= 3 ? roc(ctx.candles5m.map((c) => c.c), 2) : 0;
  let score = 0;
  score += e5 > e13 ? 0.28 : -0.28;
  score += e13 > e34 ? 0.22 : -0.22;
  score += clamp(vwapDev * 80, -0.2, 0.2);
  score += clamp(roc5 * 90, -0.18, 0.18);
  score += clamp(roc15 * 50, -0.12, 0.12);
  score += clamp(impulse5 * 40, -0.12, 0.12);
  const vote = voteFromScore(score, 0.1);
  const probability = logistic(score * 3.2);
  const confidence = clamp(Math.abs(score), 0.05, 0.95);
  const rationale =
    vote === "ABSTAIN"
      ? `EMA stack is mixed (5/13/34 = ${e5.toFixed(1)}/${e13.toFixed(1)}/${e34.toFixed(1)}); no clean micro-trend.`
      : `${vote} bias: EMA ${e5 > e13 && e13 > e34 ? "bull" : e5 < e13 && e13 < e34 ? "bear" : "partial"} stack, VWAP deviation ${(vwapDev * 100).toFixed(3)}%, 5m ROC ${(roc5 * 100).toFixed(3)}%.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    ema5: e5,
    ema13: e13,
    ema34: e34,
    vwap: vw,
    vwapDev,
    roc5,
    roc15,
    impulse5,
    score,
  });
}

export function orderflowBot(ctx, weight) {
  const meta = SPECIALISTS[1];
  const imb = bookImbalance(ctx.book, 12);
  const flow = tradeFlow(ctx.trades);
  const vols = ctx.candles1m.slice(-20).map((c) => c.v);
  const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
  const lastVol = vols.length ? vols[vols.length - 1] : 0;
  const surge = avgVol ? lastVol / avgVol : 1;
  let score = 0;
  score += clamp(imb * 0.9, -0.4, 0.4);
  score += clamp(flow.imbalance * 0.7, -0.35, 0.35);
  if (surge > 1.4) score += Math.sign(flow.imbalance || imb) * 0.12;
  if (!ctx.book && !ctx.trades?.length) {
    return pack(meta, "ABSTAIN", 0.5, 0.08, weight, "Live book and trade flow unavailable.", { surge });
  }
  const vote = voteFromScore(score, 0.09);
  const probability = logistic(score * 3);
  const confidence = clamp(Math.abs(score) * (surge > 1.15 ? 1.05 : 0.9), 0.05, 0.95);
  const rationale =
    vote === "ABSTAIN"
      ? `Book imbalance ${(imb * 100).toFixed(1)}% and CVD imbalance ${(flow.imbalance * 100).toFixed(1)}% are too balanced.`
      : `${vote}: bid/ask imbalance ${(imb * 100).toFixed(1)}%, aggressive flow ${(flow.imbalance * 100).toFixed(1)}%, volume surge ${surge.toFixed(2)}x.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    bookImbalance: imb,
    cvdDelta: flow.delta,
    flowImbalance: flow.imbalance,
    volumeSurge: surge,
    bookSource: ctx.book?.source || null,
    tradeSource: ctx.tradeSource || null,
    score,
  });
}

export function reversionBot(ctx, weight) {
  const meta = SPECIALISTS[2];
  const closes = ctx.candles1m.map((c) => c.c);
  if (closes.length < 16) {
    return pack(meta, "ABSTAIN", 0.5, 0.1, weight, "Need more candles for RSI and Bollinger fade.", {});
  }
  const r = rsi(closes, 7);
  const z = bollingerZ(closes, 20);
  const wick = wickRatios(ctx.candles1m[ctx.candles1m.length - 1]);
  let score = 0;
  if (r >= 72) score -= 0.34;
  else if (r <= 28) score += 0.34;
  else if (r >= 64) score -= 0.12;
  else if (r <= 36) score += 0.12;
  score += clamp(-z * 0.16, -0.28, 0.28);
  if (wick.upper > 0.55 && wick.body < 0.35) score -= 0.16;
  if (wick.lower > 0.55 && wick.body < 0.35) score += 0.16;
  const vote = voteFromScore(score, 0.12);
  const probability = logistic(score * 3);
  const confidence = clamp(Math.abs(score), 0.05, 0.92);
  const rationale =
    vote === "ABSTAIN"
      ? `RSI ${r.toFixed(1)} and Bollinger Z ${z.toFixed(2)} are not stretched enough to fade.`
      : `${vote} fade: RSI ${r.toFixed(1)}, Z ${z.toFixed(2)}, upper/lower wick ${(wick.upper * 100).toFixed(0)}%/${(wick.lower * 100).toFixed(0)}%.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    rsi: r,
    bollingerZ: z,
    upperWick: wick.upper,
    lowerWick: wick.lower,
    body: wick.body,
    score,
  });
}

export function regimeBot(ctx, weight) {
  const meta = SPECIALISTS[3];
  const candles = ctx.candles1m;
  const closes = candles.map((c) => c.c);
  if (candles.length < 20) {
    return pack(meta, "ABSTAIN", 0.5, 0.1, weight, "Regime sample is too short.", { veto: false });
  }
  const atr14 = atr(candles, 14);
  const park = parkinsonVol(candles, 20);
  const er = efficiencyRatio(closes, 20);
  const px = ctx.spot ?? last(closes);
  const atrPct = px ? atr14 / px : 0;
  const spread = ctx.book?.asks?.[0] && ctx.book?.bids?.[0] ? ctx.book.asks[0].price - ctx.book.bids[0].price : null;
  const spreadBps = spread != null && px ? (spread / px) * 10000 : null;
  const chop = er < 0.18 && atrPct < 0.00055;
  const unhealthy = spreadBps != null && spreadBps > 8;
  const veto = chop || unhealthy;
  const trendDir = roc(closes, 10);
  let vote = "ABSTAIN";
  let score = 0;
  if (!veto && er >= 0.28) {
    score = clamp(trendDir * 80, -0.4, 0.4);
    vote = voteFromScore(score, 0.08);
  }
  const probability = logistic(score * 2.6);
  const confidence = veto ? 0.2 : clamp(er, 0.1, 0.85);
  const rationale = veto
    ? `Chop/liquidity veto: efficiency ${er.toFixed(2)}, ATR ${(atrPct * 100).toFixed(3)}%, spread ${spreadBps == null ? "n/a" : spreadBps.toFixed(2) + " bps"}.`
    : vote === "ABSTAIN"
      ? `Tradable but directionless regime: efficiency ${er.toFixed(2)}, Parkinson ${(park * 100).toFixed(3)}%.`
      : `${vote} regime: efficiency ${er.toFixed(2)} supports continuation, ATR ${(atrPct * 100).toFixed(3)}%.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    atr: atr14,
    atrPct,
    parkinson: park,
    efficiency: er,
    spreadBps,
    chop,
    veto,
    score,
  });
}

export function fairUpProbability({ spot, strike, secondsLeft, atrPct }) {
  if (!spot || !strike) return 0.5;
  const dist = (spot - strike) / strike;
  const vol = Math.max(atrPct || 0.0004, 0.00015);
  const timeScale = Math.sqrt(Math.max(secondsLeft, 15) / 300);
  const z = dist / (vol * timeScale * 1.15);
  return clamp(logistic(z * 1.35), 0.04, 0.96);
}

export function polyEdgeBot(ctx, weight) {
  const meta = SPECIALISTS[4];
  const up = ctx.polyUp;
  const down = ctx.polyDown;
  if (up == null || down == null) {
    return pack(meta, "ABSTAIN", 0.5, 0.08, weight, "Polymarket odds unavailable for this window.", {});
  }
  const fair = fairUpProbability({
    spot: ctx.spot,
    strike: ctx.strike,
    secondsLeft: ctx.secondsLeft,
    atrPct: ctx.atrPct,
  });
  const upEdge = fair - up;
  const downEdge = 1 - fair - down;
  const drift = ctx.polyUpOpen != null ? up - ctx.polyUpOpen : 0;
  let score = 0;
  score += clamp(upEdge * 2.4, -0.45, 0.45);
  score += clamp(drift * 0.6, -0.12, 0.12);
  if (ctx.strike && ctx.spot) {
    score += clamp(((ctx.spot - ctx.strike) / ctx.strike) * 120, -0.2, 0.2);
  }
  const vote = voteFromScore(score, 0.08);
  const probability = clamp(fair, 0.02, 0.98);
  const bestEdge = Math.max(upEdge, downEdge);
  const confidence = clamp(Math.abs(bestEdge) * 2.2 + Math.abs(score) * 0.3, 0.05, 0.95);
  const rationale =
    vote === "ABSTAIN"
      ? `Fair Up ${(fair * 100).toFixed(1)}% vs market ${(up * 100).toFixed(1)}% is inside the no-edge band.`
      : `${vote}: fair Up ${(fair * 100).toFixed(1)}% vs Polymarket Up ${(up * 100).toFixed(1)}% / Down ${(down * 100).toFixed(1)}%, odds drift ${(drift * 100).toFixed(1)} pts.`;
  return pack(meta, vote, probability, confidence, weight, rationale, {
    fairUp: fair,
    marketUp: up,
    marketDown: down,
    upEdge,
    downEdge,
    drift,
    clobSpread: ctx.clobSpread,
    distance: ctx.strike && ctx.spot ? (ctx.spot - ctx.strike) / ctx.strike : null,
    score,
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

export function arbiterBot(ctx, specialists, weights, thresholds, bankroll) {
  const regime = specialists.find((b) => b.id === "regime");
  let upW = 0;
  let downW = 0;
  let activeW = 0;
  let probAcc = 0;
  for (const bot of specialists) {
    const w = (weights[bot.id] ?? bot.weight ?? 0.2) * (0.45 + 0.55 * bot.confidence);
    if (bot.vote === "UP") {
      upW += w;
      activeW += w;
    } else if (bot.vote === "DOWN") {
      downW += w;
      activeW += w;
    }
    probAcc += bot.probability * (weights[bot.id] ?? 0.2);
  }
  const specialistProb = clamp(probAcc, 0.02, 0.98);
  const marketUp = ctx.polyUp;
  const modelProb = marketUp == null ? specialistProb : clamp(0.38 * specialistProb + 0.62 * marketUp, 0.02, 0.98);
  const consensus = activeW ? Math.max(upW, downW) / activeW : 0;
  const specialistSide = upW === downW ? null : upW > downW ? "UP" : "DOWN";
  const marketSide = marketUp == null ? null : marketUp >= 0.5 ? "UP" : "DOWN";
  const favoritePrice = marketUp == null ? null : Math.max(marketUp, 1 - marketUp);
  const minFavorite = thresholds.minFavorite ?? 0.66;
  const probBump = thresholds.probBump ?? 0.08;
  let side = null;
  if (marketSide && favoritePrice != null && favoritePrice >= minFavorite) {
    const opposeW = marketSide === "UP" ? downW : upW;
    const supportW = marketSide === "UP" ? upW : downW;
    const strongOpposition = opposeW > supportW * 1.35 && consensus >= 0.72;
    if (!strongOpposition) side = marketSide;
  }
  const entryPrice = side === "UP" ? ctx.polyUp : side === "DOWN" ? ctx.polyDown : null;
  const rawSideProb = side === "UP" ? modelProb : side === "DOWN" ? 1 - modelProb : 0.5;
  const sideProb =
    side && entryPrice != null ? clamp(Math.max(rawSideProb, entryPrice + probBump), 0.02, 0.97) : rawSideProb;
  const edge = entryPrice != null ? sideProb - entryPrice : null;
  const reasons = [];
  let call = "SKIP";
  if (regime?.keyMetrics?.veto) reasons.push("RegimeBot vetoed a noisy or illiquid tape");
  if (!side) {
    reasons.push(
      favoritePrice == null
        ? "Polymarket odds unavailable"
        : `Favorite price ${(favoritePrice * 100).toFixed(1)}¢ is below the ${(minFavorite * 100).toFixed(1)}¢ conviction gate`
    );
  }
  if (side && specialistSide && specialistSide !== side && consensus >= 0.72) {
    reasons.push("Specialist consensus strongly opposes the Polymarket favorite");
  }
  const conviction = favoritePrice == null ? 0 : clamp((favoritePrice - 0.5) / 0.3, 0, 1);
  const edgeScore = edge == null ? 0 : clamp(edge / 0.08, 0, 1);
  const confidence = clamp(0.4 + 0.34 * conviction + 0.16 * consensus + 0.1 * edgeScore, 0, 1);
  if (confidence < thresholds.minConfidence) {
    reasons.push(`Confidence ${(confidence * 100).toFixed(1)}% is below ${(thresholds.minConfidence * 100).toFixed(1)}%`);
  }
  if (edge == null || edge < thresholds.minEdge) {
    reasons.push(
      edge == null
        ? "No executable Polymarket entry odds"
        : `Edge ${(edge * 100).toFixed(1)} pts is below ${(thresholds.minEdge * 100).toFixed(1)} pts`
    );
  }
  if (entryPrice != null && (entryPrice < 0.12 || entryPrice > 0.9)) {
    reasons.push("Entry odds are too close to 0 or 1 for a clean paper fill");
  }
  if (!reasons.length && side) call = side;

  let stake = 0;
  let shares = 0;
  if (call !== "SKIP" && entryPrice) {
    const b = (1 - entryPrice) / entryPrice;
    const kelly = b > 0 ? (sideProb * (b + 1) - 1) / b : 0;
    const frac = Math.max(0, kelly) * thresholds.kellyFraction;
    const raw = bankroll * Math.min(frac, thresholds.maxStakePct);
    stake = Math.max(thresholds.minStake, raw);
    stake = Math.min(stake, bankroll * thresholds.maxStakePct, bankroll * 0.05);
    if (stake < 1 || stake > bankroll) {
      call = "SKIP";
      reasons.push("Bankroll cannot support the minimum paper stake");
      stake = 0;
    } else {
      shares = stake / entryPrice;
    }
  }

  const rationale =
    call === "SKIP"
      ? `SKIP / NO BET — ${reasons.join("; ")}.`
      : `${call} paper entry at ${(entryPrice * 100).toFixed(1)}¢, model ${(sideProb * 100).toFixed(1)}%, edge ${(edge * 100).toFixed(1)} pts, consensus ${(consensus * 100).toFixed(1)}%.`;

  return {
    id: "arbiter",
    name: "ArbiterBot",
    role: "Chief Risk & Meta-Ensemble Arbiter",
    vote: call === "SKIP" ? "ABSTAIN" : call,
    call,
    probability: modelProb,
    confidence,
    weight: 1,
    rationale,
    keyMetrics: {
      consensus,
      modelProb,
      sideProb,
      edge,
      entryPrice,
      stake,
      shares,
      reasons,
      upWeight: upW,
      downWeight: downW,
    },
    skipReason: call === "SKIP" ? reasons.join("; ") : null,
    stake,
    shares,
    entryPrice,
    edge,
    modelProb,
  };
}

export function runEnsemble(ctx, model, bankroll) {
  const specialists = runSpecialists(ctx, model.weights);
  const arbiter = arbiterBot(ctx, specialists, model.weights, model.thresholds, bankroll);
  return { specialists, arbiter, votes: [...specialists, arbiter] };
}
