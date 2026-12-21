export const ENTRY_SECONDS = [90, 120, 150, 180, 210, 225];

export const DEFAULT_POLICY = {
  pMin: 0.78,
  minEdge: 0.025,
  maxEntry: 0.82,
  minEntry: 0.16,
  ultraProb: 0.9,
  ultraMaxEntry: 0.88,
  zMin: 0.85,
  minConsensus: 0.8,
  kellyFraction: 0.18,
  maxStakePct: 0.008,
  spreadBuffer: 0.01,
  drawdownPause: 0.03,
  lossHalveAfter: 2,
  entrySeconds: ENTRY_SECONDS,
};

export function sideOf(probability) {
  return probability >= 0.5 ? "UP" : "DOWN";
}

export function consensusOf(specialists, side) {
  if (!specialists?.length) return 0;
  const agree = specialists.filter((bot) => (bot.probability >= 0.5 ? "UP" : "DOWN") === side).length;
  return agree / specialists.length;
}

export function evaluateSniper({
  probability,
  zScore,
  specialists,
  marketUp,
  marketDown,
  spread = 0,
  policy = DEFAULT_POLICY,
  bankroll = 10000,
  lossStreak = 0,
  drawdown = 0,
  marketClosed = false,
  feedDown = false,
}) {
  const reasons = [];
  if (marketClosed) reasons.push("Polymarket market is already closed");
  if (feedDown) reasons.push("BTC or TWAP feed is unavailable");
  const side = sideOf(probability);
  const sideProb = side === "UP" ? probability : 1 - probability;
  const rawPrice = side === "UP" ? marketUp : marketDown;
  const entryPrice = rawPrice == null ? null : Math.min(0.99, rawPrice + Math.max(0, spread || 0) / 2 + policy.spreadBuffer);
  const consensus = consensusOf(specialists, side);
  const edge = entryPrice == null ? null : sideProb - entryPrice;
  const coinFlip = Math.abs(zScore) < policy.zMin || sideProb < policy.pMin;
  const priceCap = sideProb >= policy.ultraProb ? policy.ultraMaxEntry : policy.maxEntry;

  if (!reasons.length && coinFlip) reasons.push("coin flip protected");
  if (!reasons.length && consensus < policy.minConsensus) reasons.push("specialist consensus veto");
  if (!reasons.length && (entryPrice == null || entryPrice <= 0.01 || entryPrice >= 0.99)) {
    reasons.push("no executable Polymarket price");
  }
  if (!reasons.length && (entryPrice < policy.minEntry || entryPrice > priceCap)) {
    reasons.push(`entry ${(entryPrice * 100).toFixed(1)}¢ is outside the risk guardrail`);
  }
  if (!reasons.length && !(edge >= policy.minEdge)) reasons.push("expected value is not positive after the spread buffer");
  if (!reasons.length && drawdown >= policy.drawdownPause) reasons.push("drawdown circuit breaker");

  if (reasons.length) {
    return {
      call: reasons[0] === "Polymarket market is already closed" || reasons[0].includes("feed")
        ? "SKIP"
        : "PASS",
      side,
      sideProb,
      entryPrice,
      edge,
      consensus,
      stake: 0,
      shares: 0,
      reasons,
      sizing: "none",
    };
  }

  const fullKelly = edge / Math.max(1 - entryPrice, 0.01);
  let stake = bankroll * policy.kellyFraction * fullKelly;
  if (lossStreak >= policy.lossHalveAfter) stake *= 0.5;
  stake = Math.min(Math.max(stake, 0), bankroll * policy.maxStakePct, bankroll);
  if (!(stake >= 1)) {
    return {
      call: "PASS",
      side,
      sideProb,
      entryPrice,
      edge,
      consensus,
      stake: 0,
      shares: 0,
      reasons: ["stake below the minimum paper size"],
      sizing: "none",
    };
  }
  return {
    call: side,
    side,
    sideProb,
    entryPrice,
    edge,
    consensus,
    stake,
    shares: stake / entryPrice,
    reasons: [],
    sizing: lossStreak >= policy.lossHalveAfter ? "half-kelly" : "fractional-kelly",
  };
}

export function policyGrid() {
  const grid = [];
  for (const pMin of [0.75, 0.78, 0.8, 0.82, 0.85]) {
    for (const minEdge of [0.015, 0.025, 0.035]) {
      for (const maxEntry of [0.78, 0.82, 0.85]) {
        for (const zMin of [0.7, 0.9, 1.15]) {
          grid.push({
            ...DEFAULT_POLICY,
            pMin,
            minEdge,
            maxEntry,
            zMin,
          });
        }
      }
    }
  }
  return grid;
}
