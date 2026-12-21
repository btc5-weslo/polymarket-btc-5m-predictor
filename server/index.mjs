import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getPublicState,
  maybeStartBacktest,
  resetPaperBankroll,
  runAutoTune,
  runWalkForward,
  startLoop,
  tick,
  updateSettings,
} from "./engine.mjs";
import { listWindows, gradeLabel } from "./db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../dist");
const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/api/health", (_req, res) => {
  const state = getPublicState();
  res.json({
    ok: true,
    paperMode: true,
    lastTickAt: state.lastTickAt,
    liveSlug: state.live?.slug || null,
    btcPrice: state.live?.btcPrice || null,
    polyUp: state.live?.poly?.up || null,
    backtest: state.backtest,
    feedErrors: state.feedErrors,
  });
});

app.get("/api/state", (_req, res) => {
  res.json(getPublicState());
});

app.get("/api/ledger", (req, res) => {
  const mode = req.query.mode === "backtest" ? "backtest" : "live";
  const result = String(req.query.result || "ALL").toUpperCase();
  const rows = listWindows(mode, { limit: 200, result }).map((row) => {
    const { votes_json, ...rest } = row;
    return {
      ...rest,
      result: gradeLabel(row),
      votes: votes_json ? JSON.parse(votes_json) : [],
    };
  });
  res.json({ mode, result, rows });
});

app.post("/api/tune", async (_req, res) => {
  try {
    const result = await runAutoTune("manual");
    res.json({ ...result, state: getPublicState() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/backtest", async (req, res) => {
  try {
    const hours = Number(req.body?.hours || 24);
    const generations = Number(req.body?.generations || 5);
    runWalkForward({ hours, generations }).catch(() => {});
    res.json({ ok: true, started: true, state: getPublicState() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/settings", (req, res) => {
  const settings = updateSettings(req.body || {});
  res.json({ ok: true, settings });
});

app.post("/api/reset-bankroll", (_req, res) => {
  const bankroll = resetPaperBankroll();
  res.json({ ok: true, bankroll });
});

app.post("/api/tick", async (_req, res) => {
  await tick();
  res.json(getPublicState());
});

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(distDir, "index.html"));
  });
}

const PORT = Number(process.env.PORT || 8787);
app.listen(PORT, "0.0.0.0", () => {
  console.log(`BTC 5m paper predictor listening on http://0.0.0.0:${PORT}`);
  startLoop();
  maybeStartBacktest();
});
