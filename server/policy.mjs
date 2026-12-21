export const SIGNAL_CUTOFF_SECONDS = 90;
export const ENTRY_SECONDS = [30, 45, 60, 75, 90];

export const DEFAULT_POLICY = {
  pMin: 0.6,
  minEdge: 0.01,
  maxEntry: 0.75,
  minEntry: 0.6,
  rawMin: 0.6,
  rawMax: 0.74,
  minMove: 0.0004,
  assumedProb: null,
  ultraProb: 1,
  ultraMaxEntry: 0.75,
  zMin: 0.35,
  minConsensus: 0.6,
  kellyFraction: 0.18,
  maxStakePct: 0.008,
  spreadBuffer: 0.01,
  drawdownPause: 0.03,
  lossHalveAfter: 2,
  entrySeconds: [90],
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
  spot = null,
  strike = null,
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
  const move = spot > 0 && strike > 0 ? (spot - strike) / strike : 0;
  const alignedMove = side === "UP" ? move : -move;
  const coinFlip = Math.abs(zScore) < policy.zMin || sideProb < policy.pMin;
  const priceCap = Math.min(policy.maxEntry, 0.78);
  const rawFloor = policy.rawMin ?? policy.minEntry;
  const rawCeiling = policy.rawMax ?? priceCap;

  if (!reasons.length && coinFlip) reasons.push("coin flip protected");
  if (!reasons.length && alignedMove < (policy.minMove ?? 0)) reasons.push("spot has not confirmed the side");
  if (!reasons.length && rawPrice != null && (rawPrice < rawFloor || rawPrice > rawCeiling)) {
    reasons.push(`raw ${(rawPrice * 100).toFixed(1)}¢ is outside the payable band`);
  }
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
  for (const entrySeconds of [[90], [75, 90], [45, 90]]) {
    for (const [rawMin, rawMax] of [[0.62, 0.72], [0.68, 0.74], [0.6, 0.75]]) {
      for (const minMove of [0.0004, 0.0008]) {
        for (const assumedProb of [0.74, 0.78]) {
          const maxEntry = Math.min(0.78, rawMax + 0.02);
          grid.push({
            ...DEFAULT_POLICY,
            pMin: 0.7,
            minEdge: 0.02,
            rawMin,
            rawMax,
            minMove,
            assumedProb,
            minEntry: rawMin,
            maxEntry,
            ultraMaxEntry: maxEntry,
            zMin: 0,
            minConsensus: 0,
            entrySeconds,
          });
        }
      }
    }
  }
  return grid;
}
