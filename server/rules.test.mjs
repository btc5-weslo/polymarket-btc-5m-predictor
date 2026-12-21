import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const dbPath = path.join(os.tmpdir(), `predictor-rules-${process.pid}.sqlite`);
process.env.PREDICTOR_DB = dbPath;
for (const suffix of ["", "-wal", "-shm"]) {
  try {
    fs.unlinkSync(dbPath + suffix);
  } catch {
    // fresh temp db
  }
}

const { arbiterBot, runEnsemble } = await import("./bots.mjs");
const { DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS, db, getWindow, upsertWindow, gradeLabel } = await import("./db.mjs");
const { officialPolymarketOutcome } = await import("./feeds.mjs");
const { twapDigital, settlementVarianceSeconds, sampleTwap } = await import("./twap.mjs");
const { evaluateSniper } = await import("./policy.mjs");

function specialists(prob = 0.86, z = 1.4) {
  return ["strike", "trajectory", "smartmoney", "crossvenue", "volregime"].map((id) => ({
    id,
    vote: prob >= 0.5 ? "UP" : "DOWN",
    probability: prob,
    confidence: 0.7,
    weight: DEFAULT_WEIGHTS[id],
    keyMetrics: id === "strike" ? { z90: z } : { trendTrust: 0.6, reversionTrust: 0.4 },
  }));
}

function ctx(overrides = {}) {
  return {
    spot: 100400,
    strike: 100000,
    polyUp: 0.62,
    polyDown: 0.38,
    clobSpread: 0.01,
    marketClosed: false,
    elapsed: 150,
    ...overrides,
  };
}

const thresholds = { ...DEFAULT_THRESHOLDS };

{
  const arb = arbiterBot(ctx(), specialists(0.86, 1.4), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(arb.call, "UP");
  assert.ok(arb.stake > 0);
  assert.ok(arb.stake <= 150);
}

{
  const arb = arbiterBot(ctx({ spot: 99600, polyUp: 0.38, polyDown: 0.62 }), specialists(0.14, -1.4), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(arb.call, "DOWN");
  assert.ok(arb.stake > 0);
}

{
  const flip = arbiterBot(ctx({ spot: 100010, polyUp: 0.5, polyDown: 0.5 }), specialists(0.51, 0.12), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(flip.call, "PASS");
  assert.equal(flip.stake, 0);
}

{
  const rich = arbiterBot(ctx({ polyUp: 0.905, polyDown: 0.095 }), specialists(0.86, 1.4), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(rich.call, "PASS");
}

{
  const latePrice = arbiterBot(ctx({ polyUp: 0.8, polyDown: 0.2 }), specialists(0.92, 1.8), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(latePrice.call, "PASS");
  assert.match(latePrice.skipReason, /guardrail|payable band/);
}

{
  const closed = arbiterBot(ctx({ marketClosed: true }), specialists(), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(closed.call, "SKIP");
}

{
  const outage = arbiterBot(ctx({ spot: null, strike: null, polyUp: null, polyDown: null }), specialists(), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(outage.call, "SKIP");
}

{
  const veto = specialists(0.86, 1.4);
  veto[2].probability = 0.2;
  veto[3].probability = 0.2;
  veto[4].probability = 0.2;
  const arb = arbiterBot(ctx(), veto, DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(arb.call, "PASS");
}

{
  const decision = evaluateSniper({
    probability: 0.84,
    zScore: 1.3,
    specialists: specialists(0.84, 1.3),
    marketUp: 0.6,
    marketDown: 0.4,
    bankroll: 10000,
    drawdown: 0.04,
  });
  assert.equal(decision.call, "PASS");
}

{
  const ensemble = runEnsemble(
    {
      ...ctx(),
      secondsLeft: 150,
      candles1m: Array.from({ length: 40 }, (_, i) => ({
        t: 1_700_000_000 + i * 60,
        o: 100000 + i * 8,
        h: 100020 + i * 8,
        l: 99990 + i * 8,
        c: 100010 + i * 8,
        v: 12,
      })),
      candles5m: [],
      book: { bids: [[100000, 1]], asks: [[100010, 1]] },
      trades: [{ price: 100000, size: 1, side: "buy" }],
    },
    { weights: DEFAULT_WEIGHTS, thresholds, meta: { temperature: 1 } },
    10000
  );
  assert.equal(ensemble.votes.length, 6);
  assert.ok(["UP", "DOWN", "PASS", "SKIP"].includes(ensemble.arbiter.call));
}

upsertWindow({
  mode: "live",
  window_start: 1_700_000_000,
  slug: "btc-updown-5m-1700000000",
  status: "watching",
  created_at: 1,
});
upsertWindow({
  mode: "live",
  window_start: 1_700_000_000,
  slug: "btc-updown-5m-1700000000",
  status: "locked",
  ensemble_call: "UP",
  entry_price: 0.58,
  stake: 42,
  locked_at: 123,
  confidence: 0.71,
  votes_json: JSON.stringify([{ id: "arbiter", call: "UP" }]),
  shares: 72.4,
  created_at: 1,
});

const locked = getWindow("live", 1_700_000_000);
assert.equal(locked.status, "locked");
assert.equal(locked.ensemble_call, "UP");

upsertWindow({
  ...locked,
  ensemble_call: "DOWN",
  entry_price: 0.11,
  stake: 9,
  locked_at: 999,
  confidence: 0.2,
  votes_json: JSON.stringify([{ id: "arbiter", call: "DOWN" }]),
  status: "locked",
});
const frozen = getWindow("live", 1_700_000_000);
assert.equal(frozen.ensemble_call, "UP");
assert.equal(frozen.entry_price, 0.58);
assert.equal(frozen.stake, 42);
assert.equal(frozen.locked_at, 123);

assert.throws(() => {
  db.prepare("UPDATE windows SET ensemble_call = 'DOWN', stake = 1 WHERE mode = 'live' AND window_start = ?").run(1_700_000_000);
}, /immutable/);

upsertWindow({
  mode: "live",
  window_start: 1_700_000_600,
  slug: "btc-updown-5m-1700000600",
  status: "passed",
  ensemble_call: "PASS",
  skip_reason: "coin flip protected",
  stake: 0,
  locked_at: 77,
  votes_json: "[]",
  created_at: 3,
});
upsertWindow({
  ...getWindow("live", 1_700_000_600),
  ensemble_call: "UP",
  stake: 25,
  status: "locked",
});
assert.equal(getWindow("live", 1_700_000_600).ensemble_call, "PASS");
assert.equal(getWindow("live", 1_700_000_600).stake, 0);
assert.equal(gradeLabel(getWindow("live", 1_700_000_600)), "PASS");

{
  const fair = twapDigital({ spot: 100200, strike: 100000, sigma1m: 0.0008, df: 5, elapsedSec: 150 });
  assert.ok(fair.fairUp > 0.5);
  assert.ok(fair.zScore > 0);
  const down = twapDigital({ spot: 99800, strike: 100000, sigma1m: 0.0008, df: 5, elapsedSec: 150 });
  assert.ok(down.fairUp < 0.5);
  assert.ok(settlementVarianceSeconds(150) < 210);
  assert.ok(settlementVarianceSeconds(250) < settlementVarianceSeconds(150));
  const samples = Array.from({ length: 12 }, (_, i) => ({ ts: 1000 + i * 5, price: 100000 + i }));
  assert.ok(sampleTwap(samples, 1000, 1060) > 100000);
}

{
  assert.equal(officialPolymarketOutcome({ closed: true, resolutionStatus: "resolved", upPrice: 0, downPrice: 1 }), "DOWN");
  assert.equal(officialPolymarketOutcome({ closed: false, resolutionStatus: null, upPrice: 0.96, downPrice: 0.04 }), null);
  assert.equal(officialPolymarketOutcome({ closed: true, resolutionStatus: "resolved", upPrice: 1, downPrice: 0 }), "UP");
}

console.log(JSON.stringify({ ok: true, tests: 17 }, null, 2));
