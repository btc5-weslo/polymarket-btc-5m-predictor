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
const { DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS, db, getWindow, upsertWindow } = await import("./db.mjs");

function specialists(prob = 0.62, vote = "UP") {
  return ["momentum", "orderflow", "reversion", "regime", "polyedge"].map((id) => ({
    id,
    vote,
    probability: prob,
    confidence: 0.7,
    weight: DEFAULT_WEIGHTS[id],
  }));
}

function ctx(overrides = {}) {
  return {
    spot: 100100,
    strike: 100000,
    polyUp: 0.58,
    polyDown: 0.42,
    marketClosed: false,
    ...overrides,
  };
}

const thresholds = { ...DEFAULT_THRESHOLDS };

{
  const arb = arbiterBot(ctx(), specialists(0.64, "UP"), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(arb.call, "UP");
  assert.ok(arb.stake > 0);
}

{
  const arb = arbiterBot(ctx({ polyUp: 0.41, polyDown: 0.59 }), specialists(0.38, "DOWN"), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(arb.call, "DOWN");
  assert.ok(arb.stake > 0);
}

{
  const tied = specialists(0.5, "ABSTAIN");
  const up = arbiterBot(ctx({ spot: 100010, strike: 100000, polyUp: 0.5, polyDown: 0.5 }), tied, DEFAULT_WEIGHTS, { ...thresholds, marketBlend: 0.5 }, 10000);
  const down = arbiterBot(ctx({ spot: 99990, strike: 100000, polyUp: 0.5, polyDown: 0.5 }), tied, DEFAULT_WEIGHTS, { ...thresholds, marketBlend: 0.5 }, 10000);
  assert.equal(up.call, "UP");
  assert.equal(down.call, "DOWN");
}

{
  const closed = arbiterBot(ctx({ marketClosed: true }), specialists(), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(closed.call, "SKIP");
}

{
  const outage = arbiterBot(
    ctx({ spot: null, strike: null, polyUp: null, polyDown: null }),
    specialists(),
    DEFAULT_WEIGHTS,
    thresholds,
    10000
  );
  assert.equal(outage.call, "SKIP");
}

{
  const noPrice = arbiterBot(ctx({ polyUp: 0.995, polyDown: 0.005 }), specialists(0.8, "UP"), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.equal(noPrice.call, "SKIP");
}

{
  const low = arbiterBot(ctx({ polyUp: 0.51, polyDown: 0.49 }), specialists(0.51, "UP"), DEFAULT_WEIGHTS, thresholds, 10000);
  const high = arbiterBot(ctx({ polyUp: 0.72, polyDown: 0.28 }), specialists(0.86, "UP"), DEFAULT_WEIGHTS, thresholds, 10000);
  assert.notEqual(low.call, "SKIP");
  assert.notEqual(high.call, "SKIP");
  assert.ok(high.stake > low.stake);
}

{
  const ensemble = runEnsemble(
    {
      ...ctx(),
      secondsLeft: 210,
      candles1m: Array.from({ length: 40 }, (_, i) => ({
        t: 1_700_000_000 + i * 60,
        o: 100000 + i,
        h: 100010 + i,
        l: 99990 + i,
        c: 100005 + i,
        v: 12,
      })),
      candles5m: [],
      book: { bids: [[100000, 1]], asks: [[100010, 1]] },
      trades: [{ price: 100000, size: 1, side: "buy" }],
      atrPct: 0.002,
    },
    { weights: DEFAULT_WEIGHTS, thresholds },
    10000
  );
  assert.equal(ensemble.votes.length, 6);
  assert.notEqual(ensemble.arbiter.call, "SKIP");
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
assert.equal(frozen.confidence, 0.71);
assert.equal(frozen.votes_json, locked.votes_json);

assert.throws(() => {
  db.prepare("UPDATE windows SET ensemble_call = 'DOWN', stake = 1 WHERE mode = 'live' AND window_start = ?").run(1_700_000_000);
}, /immutable/);

upsertWindow({
  ...frozen,
  status: "resolved",
  outcome: "UP",
  btc_close: 100200,
  pnl: 18.5,
  resolved_at: 456,
  ensemble_call: "DOWN",
  stake: 1,
});
const resolved = getWindow("live", 1_700_000_000);
assert.equal(resolved.status, "resolved");
assert.equal(resolved.ensemble_call, "UP");
assert.equal(resolved.stake, 42);
assert.equal(resolved.outcome, "UP");
assert.equal(resolved.btc_close, 100200);
assert.equal(resolved.pnl, 18.5);
assert.equal(resolved.resolved_at, 456);

console.log(JSON.stringify({ ok: true, tests: 12 }, null, 2));
