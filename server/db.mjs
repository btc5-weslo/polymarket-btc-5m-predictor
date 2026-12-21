import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DATA_DIR = path.resolve("data");
const DB_PATH = process.env.PREDICTOR_DB || path.join(DATA_DIR, "predictor.sqlite");

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA busy_timeout = 4000");

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL,
  weights_json TEXT NOT NULL,
  thresholds_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS windows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  slug TEXT NOT NULL,
  title TEXT,
  polymarket_url TEXT,
  status TEXT NOT NULL,
  btc_open REAL,
  btc_close REAL,
  btc_open_source TEXT,
  btc_close_source TEXT,
  spot_outcome TEXT,
  poly_outcome TEXT,
  outcome TEXT,
  outcome_source TEXT,
  outcomes_agree INTEGER,
  poly_up REAL,
  poly_down REAL,
  entry_up REAL,
  entry_down REAL,
  ensemble_call TEXT,
  skip_reason TEXT,
  confidence REAL,
  edge REAL,
  model_prob REAL,
  stake REAL,
  entry_price REAL,
  shares REAL,
  pnl REAL,
  bankroll_after REAL,
  generation INTEGER,
  votes_json TEXT,
  rationale TEXT,
  locked_at INTEGER,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(mode, window_start)
);

CREATE TABLE IF NOT EXISTS equity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  ts INTEGER NOT NULL,
  bankroll REAL NOT NULL,
  pnl REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS tuning_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  generation INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  reason TEXT NOT NULL,
  diff_json TEXT NOT NULL,
  before_accuracy REAL,
  after_accuracy REAL,
  before_pnl REAL,
  after_pnl REAL,
  before_json TEXT,
  after_json TEXT
);

CREATE TABLE IF NOT EXISTS bot_stats (
  bot_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  abstains INTEGER NOT NULL DEFAULT 0,
  brier_sum REAL NOT NULL DEFAULT 0,
  scored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bot_id, mode)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

function ensureColumn(table, name, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((col) => col.name === name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

ensureColumn("windows", "actual_outcome", "TEXT");
ensureColumn("windows", "is_correct", "INTEGER");
ensureColumn("windows", "resolution_source", "TEXT");
ensureColumn("windows", "conviction_tier", "TEXT");
ensureColumn("model_state", "meta_json", "TEXT");

db.exec(`
UPDATE windows
SET actual_outcome = outcome
WHERE actual_outcome IS NULL AND outcome IS NOT NULL;

UPDATE windows
SET is_correct = CASE
  WHEN ensemble_call IN ('UP', 'DOWN') AND COALESCE(actual_outcome, outcome) IS NOT NULL
    THEN CASE WHEN ensemble_call = COALESCE(actual_outcome, outcome) THEN 1 ELSE 0 END
  ELSE NULL
END
WHERE status = 'resolved' AND is_correct IS NULL AND ensemble_call IN ('UP', 'DOWN');

UPDATE windows
SET resolution_source = CASE
  WHEN outcome_source IN ('polymarket', 'polymarket_official') THEN 'polymarket_official'
  WHEN outcome_source IN ('spot-proxy', 'chainlink_spot_fallback') THEN 'chainlink_spot_fallback'
  ELSE resolution_source
END
WHERE status = 'resolved' AND (resolution_source IS NULL OR resolution_source = 'pending');
`);

db.exec(`
DROP TRIGGER IF EXISTS windows_freeze_prediction;
CREATE TRIGGER windows_freeze_prediction
BEFORE UPDATE ON windows
WHEN OLD.status IN ('locked', 'skipped', 'passed', 'resolved')
 AND (
   IFNULL(NEW.ensemble_call, '') != IFNULL(OLD.ensemble_call, '')
   OR IFNULL(NEW.entry_price, -1) != IFNULL(OLD.entry_price, -1)
   OR IFNULL(NEW.stake, -1) != IFNULL(OLD.stake, -1)
   OR IFNULL(NEW.locked_at, -1) != IFNULL(OLD.locked_at, -1)
   OR IFNULL(NEW.confidence, -1) != IFNULL(OLD.confidence, -1)
   OR IFNULL(NEW.votes_json, '') != IFNULL(OLD.votes_json, '')
   OR IFNULL(NEW.shares, -1) != IFNULL(OLD.shares, -1)
   OR IFNULL(NEW.edge, -1) != IFNULL(OLD.edge, -1)
   OR IFNULL(NEW.model_prob, -1) != IFNULL(OLD.model_prob, -1)
   OR IFNULL(NEW.skip_reason, '') != IFNULL(OLD.skip_reason, '')
   OR IFNULL(NEW.rationale, '') != IFNULL(OLD.rationale, '')
   OR IFNULL(NEW.entry_up, -1) != IFNULL(OLD.entry_up, -1)
   OR IFNULL(NEW.entry_down, -1) != IFNULL(OLD.entry_down, -1)
   OR IFNULL(NEW.conviction_tier, '') != IFNULL(OLD.conviction_tier, '')
   OR (OLD.status = 'resolved' AND NEW.status != 'resolved')
   OR (OLD.status IN ('locked', 'skipped', 'passed') AND NEW.status NOT IN ('locked', 'skipped', 'passed', 'resolved'))
 )
BEGIN
  SELECT RAISE(ABORT, 'locked prediction is immutable');
END;
`);

const DEFAULT_WEIGHTS = {
  strike: 0.34,
  trajectory: 0.18,
  smartmoney: 0.18,
  crossvenue: 0.16,
  volregime: 0.14,
};

const BOT_IDS = ["strike", "trajectory", "smartmoney", "crossvenue", "volregime", "arbiter"];

db.prepare(`DELETE FROM bot_stats WHERE bot_id NOT IN (${BOT_IDS.map(() => "?").join(",")})`).run(...BOT_IDS);

const DEFAULT_THRESHOLDS = {
  minConfidence: 0.56,
  minEdge: 0.02,
  minConsensus: 0.5,
  minFavorite: 0.5,
  probBump: 0.08,
  kellyFraction: 0.18,
  marketBlend: 0.55,
  minStakePct: 0.004,
  maxStakePct: 0.008,
  minStake: 1,
  minProbeUsd: 10,
  minProbePct: 0.001,
  entrySeconds: 225,
  startingBankroll: 10000,
};

export function getSetting(key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare(
    "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

export function getMeta(key, fallback = null) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

export function setMeta(key, value) {
  db.prepare(
    "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

export function loadModel() {
  const row = db.prepare("SELECT * FROM model_state WHERE id = 1").get();
  if (!row) {
    const now = Date.now();
    db.prepare(
      "INSERT INTO model_state(id, generation, weights_json, thresholds_json, updated_at) VALUES (1, 1, ?, ?, ?)"
    ).run(JSON.stringify(DEFAULT_WEIGHTS), JSON.stringify(DEFAULT_THRESHOLDS), now);
    return {
      generation: 1,
      weights: { ...DEFAULT_WEIGHTS },
      thresholds: { ...DEFAULT_THRESHOLDS },
      meta: null,
    };
  }
  let meta = null;
  try {
    meta = row.meta_json ? JSON.parse(row.meta_json) : null;
  } catch {
    meta = null;
  }
  let weights = { ...DEFAULT_WEIGHTS };
  try {
    const parsed = JSON.parse(row.weights_json);
    const keys = Object.keys(DEFAULT_WEIGHTS);
    if (parsed && keys.every((key) => Number.isFinite(parsed[key]))) {
      weights = Object.fromEntries(keys.map((key) => [key, parsed[key]]));
    }
  } catch {
    weights = { ...DEFAULT_WEIGHTS };
  }
  return {
    generation: row.generation,
    weights,
    thresholds: { ...DEFAULT_THRESHOLDS, ...JSON.parse(row.thresholds_json) },
    meta,
  };
}

export function saveModel(model) {
  db.prepare(
    "UPDATE model_state SET generation = ?, weights_json = ?, thresholds_json = ?, meta_json = ?, updated_at = ? WHERE id = 1"
  ).run(
    model.generation,
    JSON.stringify(model.weights),
    JSON.stringify(model.thresholds),
    model.meta ? JSON.stringify(model.meta) : null,
    Date.now()
  );
}

export function upsertWindow(row) {
  const existing = db
    .prepare("SELECT id FROM windows WHERE mode = ? AND window_start = ?")
    .get(row.mode, row.window_start);
  if (!existing) {
    db.prepare(`
      INSERT OR IGNORE INTO windows (
        mode, window_start, slug, title, polymarket_url, status,
        btc_open, btc_close, btc_open_source, btc_close_source,
        spot_outcome, poly_outcome, outcome, outcome_source, outcomes_agree,
        poly_up, poly_down, entry_up, entry_down,
        ensemble_call, skip_reason, confidence, edge, model_prob,
        stake, entry_price, shares, pnl, bankroll_after, generation,
        votes_json, rationale, locked_at, resolved_at, created_at,
        actual_outcome, is_correct, resolution_source, conviction_tier
      ) VALUES (
        @mode, @window_start, @slug, @title, @polymarket_url, @status,
        @btc_open, @btc_close, @btc_open_source, @btc_close_source,
        @spot_outcome, @poly_outcome, @outcome, @outcome_source, @outcomes_agree,
        @poly_up, @poly_down, @entry_up, @entry_down,
        @ensemble_call, @skip_reason, @confidence, @edge, @model_prob,
        @stake, @entry_price, @shares, @pnl, @bankroll_after, @generation,
        @votes_json, @rationale, @locked_at, @resolved_at, @created_at,
        @actual_outcome, @is_correct, @resolution_source, @conviction_tier
      )
    `).run(normalizeWindow(row));
    const inserted = db.prepare("SELECT * FROM windows WHERE mode = ? AND window_start = ?").get(row.mode, row.window_start);
    if (!inserted) return null;
    if (inserted.status === "watching" || inserted.created_at === row.created_at) return inserted;
  }
  const current = db
    .prepare("SELECT * FROM windows WHERE mode = ? AND window_start = ?")
    .get(row.mode, row.window_start);
  const next = freezePrediction(current, row);
  db.prepare(`
    UPDATE windows SET
      slug=@slug, title=@title, polymarket_url=@polymarket_url, status=@status,
      btc_open=@btc_open, btc_close=@btc_close, btc_open_source=@btc_open_source, btc_close_source=@btc_close_source,
      spot_outcome=@spot_outcome, poly_outcome=@poly_outcome, outcome=@outcome, outcome_source=@outcome_source,
      outcomes_agree=@outcomes_agree, poly_up=@poly_up, poly_down=@poly_down, entry_up=@entry_up, entry_down=@entry_down,
      ensemble_call=@ensemble_call, skip_reason=@skip_reason, confidence=@confidence, edge=@edge, model_prob=@model_prob,
      stake=@stake, entry_price=@entry_price, shares=@shares, pnl=@pnl, bankroll_after=@bankroll_after,
      generation=@generation, votes_json=@votes_json, rationale=@rationale, locked_at=@locked_at, resolved_at=@resolved_at,
      actual_outcome=@actual_outcome, is_correct=@is_correct, resolution_source=@resolution_source, conviction_tier=@conviction_tier
    WHERE id=@id
  `).run(updateParams(next, current.id));
  return db.prepare("SELECT * FROM windows WHERE id = ?").get(current.id);
}

const FROZEN_PREDICTION_FIELDS = [
  "ensemble_call",
  "entry_price",
  "stake",
  "locked_at",
  "confidence",
  "votes_json",
  "shares",
  "edge",
  "model_prob",
  "skip_reason",
  "rationale",
  "entry_up",
  "entry_down",
  "generation",
  "conviction_tier",
];

function freezePrediction(current, incoming) {
  const frozen = current.status === "locked" || current.status === "skipped" || current.status === "passed" || current.status === "resolved";
  if (!frozen) return { ...current, ...incoming };
  const next = { ...current };
  const allowed = [
    "status",
    "title",
    "slug",
    "polymarket_url",
    "btc_close",
    "btc_close_source",
    "spot_outcome",
    "poly_outcome",
    "outcome",
    "outcome_source",
    "outcomes_agree",
    "poly_up",
    "poly_down",
    "pnl",
    "bankroll_after",
    "resolved_at",
    "actual_outcome",
    "is_correct",
    "resolution_source",
  ];
  for (const key of allowed) {
    if (incoming[key] !== undefined && incoming[key] !== null) next[key] = incoming[key];
  }
  if (current.status === "resolved") next.status = "resolved";
  else if (incoming.status === "resolved") next.status = "resolved";
  else next.status = current.status;
  for (const key of FROZEN_PREDICTION_FIELDS) next[key] = current[key];
  if (current.btc_open != null) next.btc_open = current.btc_open;
  return next;
}

function updateParams(row, id) {
  const n = normalizeWindow(row);
  return {
    id,
    slug: n.slug,
    title: n.title,
    polymarket_url: n.polymarket_url,
    status: n.status,
    btc_open: n.btc_open,
    btc_close: n.btc_close,
    btc_open_source: n.btc_open_source,
    btc_close_source: n.btc_close_source,
    spot_outcome: n.spot_outcome,
    poly_outcome: n.poly_outcome,
    outcome: n.outcome,
    outcome_source: n.outcome_source,
    outcomes_agree: n.outcomes_agree,
    poly_up: n.poly_up,
    poly_down: n.poly_down,
    entry_up: n.entry_up,
    entry_down: n.entry_down,
    ensemble_call: n.ensemble_call,
    skip_reason: n.skip_reason,
    confidence: n.confidence,
    edge: n.edge,
    model_prob: n.model_prob,
    stake: n.stake,
    entry_price: n.entry_price,
    shares: n.shares,
    pnl: n.pnl,
    bankroll_after: n.bankroll_after,
    generation: n.generation,
    votes_json: n.votes_json,
    rationale: n.rationale,
    locked_at: n.locked_at,
    resolved_at: n.resolved_at,
    actual_outcome: n.actual_outcome,
    is_correct: n.is_correct,
    resolution_source: n.resolution_source,
    conviction_tier: n.conviction_tier,
  };
}

function normalizeWindow(row) {
  return {
    mode: row.mode,
    window_start: row.window_start,
    slug: row.slug,
    title: row.title ?? null,
    polymarket_url: row.polymarket_url ?? null,
    status: row.status,
    btc_open: row.btc_open ?? null,
    btc_close: row.btc_close ?? null,
    btc_open_source: row.btc_open_source ?? null,
    btc_close_source: row.btc_close_source ?? null,
    spot_outcome: row.spot_outcome ?? null,
    poly_outcome: row.poly_outcome ?? null,
    outcome: row.outcome ?? null,
    outcome_source: row.outcome_source ?? null,
    outcomes_agree: row.outcomes_agree ?? null,
    poly_up: row.poly_up ?? null,
    poly_down: row.poly_down ?? null,
    entry_up: row.entry_up ?? null,
    entry_down: row.entry_down ?? null,
    ensemble_call: row.ensemble_call ?? null,
    skip_reason: row.skip_reason ?? null,
    confidence: row.confidence ?? null,
    edge: row.edge ?? null,
    model_prob: row.model_prob ?? null,
    stake: row.stake ?? null,
    entry_price: row.entry_price ?? null,
    shares: row.shares ?? null,
    pnl: row.pnl ?? null,
    bankroll_after: row.bankroll_after ?? null,
    generation: row.generation ?? null,
    votes_json: row.votes_json ?? null,
    rationale: row.rationale ?? null,
    locked_at: row.locked_at ?? null,
    resolved_at: row.resolved_at ?? null,
    created_at: row.created_at ?? Date.now(),
    actual_outcome: row.actual_outcome ?? row.outcome ?? null,
    is_correct: row.is_correct ?? null,
    resolution_source: row.resolution_source ?? null,
    conviction_tier: row.conviction_tier ?? null,
  };
}

export function decorateResolution(row) {
  if (!row) return null;
  const actual = row.actual_outcome || (row.status === "resolved" ? row.outcome : null) || null;
  let isCorrect = null;
  if (row.status === "resolved" && (row.ensemble_call === "UP" || row.ensemble_call === "DOWN") && actual) {
    isCorrect = row.ensemble_call === actual;
  }
  let source = row.resolution_source;
  if (!source) {
    if (row.status !== "resolved") source = "pending";
    else if (row.outcome_source === "polymarket" || row.outcome_source === "polymarket_official") source = "polymarket_official";
    else if (row.outcome_source === "spot-proxy" || row.outcome_source === "chainlink_spot_fallback") source = "chainlink_spot_fallback";
    else source = "pending";
  }
  return {
    ...row,
    actual_outcome: actual,
    is_correct: isCorrect,
    resolution_source: source,
    conviction_tier: row.conviction_tier || null,
  };
}

export function getWindow(mode, windowStart) {
  return db.prepare("SELECT * FROM windows WHERE mode = ? AND window_start = ?").get(mode, windowStart);
}

export function listWindows(mode, { limit = 80, result = "ALL" } = {}) {
  const rows = db
    .prepare("SELECT * FROM windows WHERE mode = ? ORDER BY window_start DESC LIMIT 400")
    .all(mode);
  const filtered =
    result === "WIN" || result === "LOSS" || result === "SKIP" || result === "PASS"
      ? rows.filter((r) => gradeLabel(r) === result)
      : rows;
  return filtered.slice(0, limit);
}

export function gradeLabel(row) {
  if (!row) return "PENDING";
  if (row.ensemble_call === "SKIP" || row.status === "skipped") return "SKIP";
  if (row.ensemble_call === "PASS" || row.status === "passed") return row.status === "resolved" ? "PASS" : "PASS";
  if (row.status !== "resolved") return row.status === "locked" ? "LOCKED" : "PENDING";
  const actual = row.actual_outcome || row.outcome;
  if (!actual || !row.ensemble_call) return "PENDING";
  return row.ensemble_call === actual ? "WIN" : "LOSS";
}

export function allResolved(mode) {
  return db
    .prepare("SELECT * FROM windows WHERE mode = ? AND status = 'resolved' ORDER BY window_start ASC")
    .all(mode);
}

export function insertEquity(mode, bankroll, pnl) {
  db.prepare("INSERT INTO equity(mode, ts, bankroll, pnl) VALUES (?, ?, ?, ?)").run(
    mode,
    Date.now(),
    bankroll,
    pnl
  );
}

export function listEquity(mode, limit = 400) {
  return db
    .prepare("SELECT ts, bankroll, pnl FROM equity WHERE mode = ? ORDER BY ts ASC")
    .all(mode)
    .slice(-limit);
}

export function insertTuning(entry) {
  db.prepare(`
    INSERT INTO tuning_log(mode, generation, ts, reason, diff_json, before_accuracy, after_accuracy, before_pnl, after_pnl, before_json, after_json)
    VALUES (@mode, @generation, @ts, @reason, @diff_json, @before_accuracy, @after_accuracy, @before_pnl, @after_pnl, @before_json, @after_json)
  `).run(entry);
}

export function listTuning(limit = 60) {
  return db.prepare("SELECT * FROM tuning_log ORDER BY id DESC LIMIT ?").all(limit);
}

export function ensureBotStats(mode) {
  const ids = BOT_IDS;
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO bot_stats(bot_id, mode, wins, losses, abstains, brier_sum, scored) VALUES (?, ?, 0, 0, 0, 0, 0)"
  );
  for (const id of ids) stmt.run(id, mode);
}

export function resetBotStats(mode) {
  db.prepare("DELETE FROM bot_stats WHERE mode = ?").run(mode);
  ensureBotStats(mode);
}

export function recordBotResult(mode, botId, vote, outcome, probUp) {
  ensureBotStats(mode);
  if (vote === "ABSTAIN" || vote === "SKIP") {
    db.prepare("UPDATE bot_stats SET abstains = abstains + 1 WHERE bot_id = ? AND mode = ?").run(botId, mode);
    return;
  }
  const win = vote === outcome ? 1 : 0;
  const brierScore = brierSafe(probUp, outcome === "UP");
  db.prepare(`
    UPDATE bot_stats
    SET wins = wins + ?, losses = losses + ?, brier_sum = brier_sum + ?, scored = scored + 1
    WHERE bot_id = ? AND mode = ?
  `).run(win, win ? 0 : 1, brierScore, botId, mode);
}

function brierSafe(probUp, outcomeUp) {
  const p = Math.max(0.01, Math.min(0.99, Number(probUp) || 0.5));
  const y = outcomeUp ? 1 : 0;
  return (p - y) ** 2;
}

export function getBotStats(mode) {
  ensureBotStats(mode);
  return db.prepare("SELECT * FROM bot_stats WHERE mode = ?").all(mode);
}

export function countWindows(mode) {
  return db.prepare("SELECT COUNT(*) AS n FROM windows WHERE mode = ?").get(mode).n;
}

export function clearMode(mode) {
  db.prepare("DELETE FROM windows WHERE mode = ?").run(mode);
  db.prepare("DELETE FROM equity WHERE mode = ?").run(mode);
  resetBotStats(mode);
}

export { DEFAULT_WEIGHTS, DEFAULT_THRESHOLDS, DB_PATH };
