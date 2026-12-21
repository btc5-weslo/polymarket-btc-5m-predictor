import { useEffect, useMemo, useState } from "react";

const money = (n, d = 2) =>
  n == null || Number.isNaN(n)
    ? "—"
    : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: d, minimumFractionDigits: d });

const pct = (n, d = 1) => (n == null || Number.isNaN(n) ? "—" : `${(n * 100).toFixed(d)}%`);
const px = (n) => (n == null ? "—" : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

function fmtCountdown(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function fmtLockIn(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function windowLabel(ts) {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function LineChart({ series, color = "#1652F0", strike, height = 180 }) {
  const width = 640;
  if (!series?.length) {
    return <div className="muted">Waiting for live series…</div>;
  }
  const ys = series.map((p) => p.y);
  if (strike != null) ys.push(strike);
  const min = Math.min(...ys);
  const max = Math.max(...ys);
  const pad = (max - min) * 0.12 || 1;
  const lo = min - pad;
  const hi = max + pad;
  const x = (i) => (i / Math.max(series.length - 1, 1)) * (width - 16) + 8;
  const y = (v) => height - 12 - ((v - lo) / (hi - lo)) * (height - 24);
  const d = series.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join(" ");
  const strikeY = strike != null ? y(strike) : null;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img">
      {strikeY != null && (
        <line x1="8" x2={width - 8} y1={strikeY} y2={strikeY} stroke="#6e6e73" strokeDasharray="4 4" />
      )}
      <path d={d} fill="none" stroke={color} strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function VoteBadge({ vote }) {
  const v = vote || "ABSTAIN";
  const cls = v === "UP" ? "up" : v === "DOWN" ? "down" : "skip";
  return <span className={`chip ${cls}`}>{v === "ABSTAIN" ? "ABSTAIN" : v}</span>;
}

export default function App() {
  const [state, setState] = useState(null);
  const [theme, setTheme] = useState(() => localStorage.getItem("theme") || "light");
  const [ledgerMode, setLedgerMode] = useState("live");
  const [filter, setFilter] = useState("ALL");
  const [openRow, setOpenRow] = useState(null);
  const [busy, setBusy] = useState("");
  const [settings, setSettings] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("theme", theme);
  }, [theme]);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        const res = await fetch("/api/state");
        if (!res.ok) throw new Error(`State ${res.status}`);
        const json = await res.json();
        if (!alive) return;
        setState(json);
        setSettings((prev) => prev || json.settings);
        setError("");
      } catch (err) {
        if (alive) setError(err.message);
      }
    }
    load();
    const id = setInterval(load, 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const live = state?.live;
  const stats = state?.liveStats;
  const back = state?.backStats;
  const gate = state?.graduation;
  const up = live?.poly?.up ?? 0.5;

  const equitySeries = useMemo(() => {
    const start = state?.settings?.startingBankroll || 10000;
    const rows = state?.equityLive || [];
    const points = [{ y: start }, ...rows.map((r) => ({ y: r.bankroll }))];
    if (points.length === 1) points.push({ y: state?.bankroll || start });
    return points;
  }, [state]);

  const btcSeries = useMemo(() => {
    const candles = live?.candles1m || [];
    const start = live?.windowStart;
    const inWindow = candles.filter((c) => !start || c.t >= start - 15 * 60);
    return inWindow.map((c) => ({ y: c.c }));
  }, [live]);

  const ledger = (ledgerMode === "backtest" ? state?.backLedger : state?.liveLedger) || [];
  const filtered = ledger.filter((row) => filter === "ALL" || row.result === filter);

  async function post(url, body) {
    setBusy(url);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : "{}",
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Request failed");
      if (json.state) setState(json.state);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  const lockedNow = ["locked", "passed", "skipped"].includes(live?.prediction?.status) || (live?.prediction?.status === "resolved" && ["UP", "DOWN", "PASS", "SKIP"].includes(live?.prediction?.ensemble_call));
  const bots = lockedNow && live?.prediction?.votes?.length ? live.prediction.votes : live?.ensemble?.votes || [];
  const elapsed =
    live?.windowStart != null ? Math.max(0, Math.floor(Date.now() / 1000) - live.windowStart) : live?.elapsed ?? null;
  const sniperStatus = live?.sniperStatus || (lockedNow ? "LOCKED" : "WATCHING (0–90s)");
  const signalLeft = elapsed == null ? null : Math.max(0, 90 - elapsed);
  const lockedElapsed =
    live?.prediction?.locked_at && live?.windowStart ? live.prediction.locked_at / 1000 - live.windowStart : null;
  const entryPx = live?.prediction?.entry_price;
  const payout = entryPx > 0 ? 1 / entryPx : null;
  const winRoi = entryPx > 0 ? (1 - entryPx) / entryPx : null;
  const botStats = Object.fromEntries((state?.liveBots || []).map((b) => [b.bot_id, b]));
  const backBotStats = Object.fromEntries((state?.backBots || []).map((b) => [b.bot_id, b]));

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">
          <div className="mark">PM</div>
          <div>
            <h1>BTC 5-Minute Predictor</h1>
            <p>Polymarket × Apple paper desk</p>
          </div>
        </div>
        <div className="top-actions">
          <span className="chip paper">PAPER MODE</span>
          <button className="ghost" onClick={() => setTheme(theme === "light" ? "dark" : "light")}>
            {theme === "light" ? "Dark" : "Light"}
          </button>
        </div>
      </div>

      <section className="hero">
        <div className="hero-grid">
          <div>
            <div className="kicker">Live 5-minute window</div>
            <h2>{live?.title || "Loading Polymarket BTC Up/Down…"}</h2>
            <div className="meta-row">
              <a href={live?.url} target="_blank" rel="noreferrer">
                {live?.slug || "polymarket.com"}
              </a>
              <span className="chip">{live?.ticker?.source || "composite"} feed</span>
              <span className="chip">{live?.btcOpenSource || "twap strike"}</span>
              <span className="chip">Gen {state?.model?.generation ?? "—"}</span>
            </div>
            <div className="price-xl num">{px(live?.btcPrice)}</div>
            <div className="muted num">Live composite BTC · strike source {live?.btcOpenSource || "pending"}</div>
            <div className={`delta num ${ (live?.delta || 0) >= 0 ? "up" : "down"}`}>
              {live?.delta == null ? "60s TWAP strike pending" : `${live.delta >= 0 ? "+" : ""}${px(live.delta)} vs 60s TWAP strike ${px(live.btcOpen)}`}
            </div>
            <div className="odds-row" style={{ marginTop: 12 }}>
              <span className="chip up">Up {pct(live?.poly?.up)}</span>
              <span className="chip down">Down {pct(live?.poly?.down)}</span>
              <span className="chip">Spread {live?.poly?.spread == null ? "—" : live.poly.spread.toFixed(3)}</span>
            </div>
            <div className="prob" aria-label="Live Up probability">
              <span style={{ width: `${Math.max(0, Math.min(100, up * 100))}%` }} />
            </div>
          </div>
          <div>
            <div className="kicker">0–90s Signal Window</div>
            <div className="countdown num">{signalLeft == null ? "—" : fmtLockIn(signalLeft)}</div>
            <div className="muted">Hard cutoff at 01:30 · window closes in {fmtCountdown(live?.secondsLeft)}</div>
            <div className="gate">
              <div className="chip-row">
                <span className="chip paper">{gate?.label || "Paper Mode locked"}</span>
                <span className="muted num">
                  {gate?.resolvedBets ?? 0}/{gate?.requiredBets ?? 30} bets · {(gate?.resolvedBets || 0) >= 5 ? pct(gate?.rollingAccuracy) : "—"} vs 75%
                </span>
              </div>
              <div className="gate-bar" style={{ marginTop: 8 }}>
                <span style={{ width: `${Math.round((gate?.progress || 0) * 100)}%` }} />
              </div>
            </div>
            <div style={{ marginTop: 12 }}>
              {sniperStatus === "LOCKED" ? (
                <>
                  <span className="chip locked">LOCKED</span>
                  <div className="price-xl num" style={{ fontSize: 28, marginTop: 8 }}>
                    {live?.prediction?.ensemble_call || "—"}
                  </div>
                  <div className="muted num">
                    Locked At {lockedElapsed == null ? "—" : fmtLockIn(lockedElapsed)} · {((entryPx || 0) * 100).toFixed(1)}¢ · {payout == null ? "—" : `${payout.toFixed(2)}x`} · win payout {winRoi == null ? "—" : pct(winRoi, 0)} · stake {money(live.prediction.stake)} · this call stays fixed
                  </div>
                </>
              ) : sniperStatus.startsWith("PASSED") || sniperStatus === "SKIPPED" ? (
                <>
                  <span className="chip skip">{sniperStatus}</span>
                  <div className="muted">{live?.prediction?.rationale || live?.prediction?.skip_reason || "Frozen at the 90-second cutoff"}</div>
                </>
              ) : (
                <div className="muted num">WATCHING (0–90s) · {fmtLockIn(signalLeft)} left before the cutoff</div>
              )}
            </div>
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        {state?.feedErrors?.length ? <div className="error">{state.feedErrors[0]}</div> : null}
      </section>

      <section className="kpis">
        <article className="kpi">
          <div className="label">Paper bankroll</div>
          <div className="value num">{money(state?.bankroll)}</div>
          <div className="sub num">
            PnL {money(stats?.pnl || 0)} · {pct(state?.bankroll && stats ? stats.pnl / (state.settings?.startingBankroll || 10000) : 0)}
          </div>
        </article>
        <article className="kpi">
          <div className="label">Traded accuracy</div>
          <div className="value num">{stats?.traded ? pct(stats?.accuracy) : "—"}</div>
          <div className="sub num">
            {stats?.wins ?? 0}W / {stats?.losses ?? 0}L · passed {stats?.passed ?? 0} · test {state?.backtestSummary?.test?.wins ?? "—"}/{state?.backtestSummary?.test?.traded ?? "—"} · {pct(state?.backtestSummary?.test?.accuracy)}
          </div>
        </article>
        <article className="kpi">
          <div className="label">High-conviction A-tier</div>
          <div className="value num">{stats?.aTierTraded ? pct(stats?.aTierAccuracy) : "—"}</div>
          <div className="sub num">
            {stats?.aTierWins ?? 0}/{stats?.aTierTraded ?? 0} live · val {state?.backtestSummary?.validation?.aTierWins ?? "—"}/{state?.backtestSummary?.validation?.aTierTraded ?? "—"} · {pct(state?.backtestSummary?.validation?.aTierAccuracy)} · target 75%+
          </div>
        </article>
        <article className="kpi">
          <div className="label">Brier / profit factor</div>
          <div className="value num">{stats?.brier == null ? "—" : stats.brier.toFixed(3)}</div>
          <div className="sub num">
            PF {(stats?.traded || 0) >= 5 && stats?.profitFactor != null ? stats.profitFactor.toFixed(2) : "—"} · val Brier {state?.backtestSummary?.validation?.brier == null ? "—" : state.backtestSummary.validation.brier.toFixed(3)}
          </div>
        </article>
        <article className="kpi">
          <div className="label">Profit factor / streak</div>
          <div className="value num">{(stats?.traded || 0) >= 5 && stats?.profitFactor != null ? stats.profitFactor.toFixed(2) : "—"}</div>
          <div className="sub num">Win streak {stats?.winStreak ?? 0}</div>
        </article>
        <article className="kpi">
          <div className="label">Tuning generation</div>
          <div className="value num">{state?.model?.generation ?? "—"}</div>
          <div className="sub">{state?.backtest?.message || "Idle"}</div>
        </article>
      </section>

      <section className="charts">
        <article className="panel">
          <h3>Paper equity curve</h3>
          <LineChart series={equitySeries} color="#1652F0" />
          <div className="muted">Live paper bankroll only. Walk-forward equity stays in the backtest ledger and is not mixed into this curve.</div>
        </article>
        <article className="panel">
          <h3>Composite BTC vs 60s TWAP strike</h3>
          <LineChart series={btcSeries} color={ (live?.delta || 0) >= 0 ? "#00B67A" : "#E5484D"} strike={live?.btcOpen} />
          <div className="muted">Live composite BTC against the 60-second TWAP strike ({live?.btcOpenSource || "pending"}). Dashed line is the strike.</div>
        </article>
      </section>

      <h3 className="section-title">{lockedNow ? `6-Bot Team War Room · ${sniperStatus}` : "6-Bot Team War Room · watching for a sniper entry"}</h3>
      <section className="bots">
        {bots.map((bot) => {
          const liveAcc = botStats[bot.id];
          const btAcc = backBotStats[bot.id];
          const weight = state?.model?.weights?.[bot.id];
          return (
            <article className="bot" key={bot.id}>
              <header>
                <div>
                  <h4>{bot.name}</h4>
                  <div className="role">{bot.role}</div>
                </div>
                <VoteBadge vote={bot.call || bot.vote} />
              </header>
              <div className="bar">
                <span style={{ width: `${Math.round((bot.confidence || 0) * 100)}%` }} />
              </div>
              <div className="metrics">
                <div>P(Up) <strong className="num">{pct(bot.probability)}</strong></div>
                <div>Contribution <strong className="num">{weight == null ? (bot.id === "arbiter" ? "meta" : "—") : pct(weight)}</strong></div>
                <div>Live acc. <strong className="num">{liveAcc?.scored >= 5 ? pct(liveAcc.accuracy) : "—"}</strong></div>
                <div>Backtest acc. <strong className="num">{btAcc?.scored >= 5 ? pct(btAcc.accuracy) : "—"}</strong></div>
                <div>Live Brier <strong className="num">{liveAcc?.scored >= 5 && liveAcc.brier != null ? liveAcc.brier.toFixed(3) : "—"}</strong></div>
                <div>Backtest Brier <strong className="num">{btAcc?.scored >= 5 && btAcc.brier != null ? btAcc.brier.toFixed(3) : "—"}</strong></div>
              </div>
              <p>{bot.rationale}</p>
            </article>
          );
        })}
      </section>

      <section className="panel" style={{ marginBottom: 14 }}>
        <h3>Prediction & Resolution Ledger</h3>
        <div className="tabs">
          <button className={ledgerMode === "live" ? "active" : "ghost"} onClick={() => setLedgerMode("live")}>Live Paper</button>
          <button className={ledgerMode === "backtest" ? "active" : "ghost"} onClick={() => setLedgerMode("backtest")}>Walk-Forward Backtest</button>
          {["ALL", "WIN", "LOSS", "PASS", "SKIP"].map((f) => (
            <button key={f} className={filter === f ? "active" : "ghost"} onClick={() => setFilter(f)}>{f}</button>
          ))}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Window</th>
                <th>Call</th>
                <th>Tier</th>
                <th>Entry</th>
                <th>Outcome</th>
                <th>Result</th>
                <th>PnL</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => (
                <FragmentRow
                  key={`${row.mode}-${row.window_start}`}
                  row={row}
                  open={openRow === `${row.mode}-${row.window_start}`}
                  onToggle={() =>
                    setOpenRow(openRow === `${row.mode}-${row.window_start}` ? null : `${row.mode}-${row.window_start}`)
                  }
                />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel" style={{ marginBottom: 14 }}>
        <h3>3-Way Walk-Forward · Train / Validation / Untouched Test</h3>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Split</th>
                <th>Traded accuracy</th>
                <th>Traded / windows</th>
                <th>Passed</th>
                <th>Avg entry</th>
                <th>Avg win payout</th>
                <th>Brier</th>
                <th>PnL</th>
                <th>Profit factor</th>
                <th>Max drawdown</th>
              </tr>
            </thead>
            <tbody>
              {[
                ["Train", state?.backtestSummary?.train],
                ["Validation", state?.backtestSummary?.validation],
                ["Untouched Test", state?.backtestSummary?.test],
              ].map(([name, row]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td className="num">{row?.traded ? `${row.wins}/${row.traded} · ${pct(row.accuracy)}` : "—"}</td>
                  <td className="num">{row ? `${row.traded}/${row.windows}` : "—"}</td>
                  <td className="num">{row?.passed ?? "—"}</td>
                  <td className="num">{row?.avgEntry == null ? "—" : `${(row.avgEntry * 100).toFixed(1)}¢`}</td>
                  <td className="num">{row?.avgWinRoi == null ? "—" : pct(row.avgWinRoi, 0)}</td>
                  <td className="num">{row?.brier == null ? "—" : row.brier.toFixed(3)}</td>
                  <td className="num">{row?.pnl == null ? "—" : money(row.pnl)}</td>
                  <td className="num">{row?.profitFactor == null ? "—" : row.profitFactor.toFixed(2)}</td>
                  <td className="num">{row?.maxDrawdown == null ? "—" : pct(row.maxDrawdown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="muted" style={{ marginTop: 8 }}>
          Policy is chosen on validation only. The test split is scored once. Paper mode stays locked until live traded accuracy is at least 75%.
        </div>
      </section>

      <section className="lab-grid">
        <article className="panel">
          <h3>Auto-Tuner & Calibration Lab</h3>
          <h4 className="breakdown-title">Bot Contribution & Calibration Breakdown</h4>
          <div className="table-wrap" style={{ marginBottom: 12 }}>
            <table>
              <thead>
                <tr>
                  <th>Bot</th>
                  <th>Test accuracy</th>
                  <th>Test Brier</th>
                  <th>Ensemble weight</th>
                </tr>
              </thead>
              <tbody>
                {[
                  ["strike", "StrikeOracleBot"],
                  ["trajectory", "MicroTrajectoryBot"],
                  ["smartmoney", "SmartMoneyBot"],
                  ["crossvenue", "CrossVenueFlowBot"],
                  ["volregime", "VolatilityRegimeBot"],
                  ["arbiter", "ChiefArbiterBot"],
                ].map(([id, name]) => {
                  const row = state?.backtestSummary?.testBots?.[id] || state?.backtestSummary?.validationBots?.[id];
                  const weight = id === "arbiter" ? null : state?.model?.weights?.[id];
                  return (
                    <tr key={id}>
                      <td>{name}</td>
                      <td className="num">{row?.scored ? `${row.wins}/${row.scored} · ${pct(row.accuracy)}` : "—"}</td>
                      <td className="num">{row?.brier == null ? "—" : row.brier.toFixed(3)}</td>
                      <td className="num">{id === "arbiter" ? "stacked" : weight == null ? "—" : pct(weight)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="muted" style={{ marginBottom: 12 }}>
            {state?.backtestSummary?.arbiterBeatsSpecialists
              ? "Untouched test: ChiefArbiterBot matches or beats every specialist on accuracy and Brier."
              : "Untouched-test specialist comparison will appear after the walk-forward run."}
          </div>
          <div className="metrics" style={{ marginBottom: 12 }}>
            <div>Signal window <strong className="num">00:00–01:30</strong></div>
            <div>P min <strong className="num">{pct(state?.model?.meta?.policy?.pMin ?? state?.backtestSummary?.policy?.pMin)}</strong></div>
            <div>Max stake <strong className="num">{pct(state?.model?.thresholds?.maxStakePct)}</strong></div>
          </div>
          <div className="chip-row" style={{ marginBottom: 12 }}>
            <button className="primary" disabled={!!busy} onClick={() => post("/api/tune")}>
              Run Auto-Tune Iteration
            </button>
            <button className="ghost" disabled={!!busy || state?.backtest?.running} onClick={() => post("/api/backtest", { hours: 168 })}>
              Re-run 7-day Walk-Forward
            </button>
          </div>
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              post("/api/settings", {
                startingBankroll: Number(settings.startingBankroll),
                maxStakePct: Number(settings.maxStakePct),
                kellyFraction: Number(settings.kellyFraction),
              });
            }}
          >
            <label>Starting bankroll
              <input className="num" value={settings?.startingBankroll ?? ""} onChange={(e) => setSettings({ ...settings, startingBankroll: e.target.value })} />
            </label>
            <label>Max stake %
              <input className="num" value={settings?.maxStakePct ?? ""} onChange={(e) => setSettings({ ...settings, maxStakePct: e.target.value })} />
            </label>
            <label>Kelly fraction
              <input className="num" value={settings?.kellyFraction ?? ""} onChange={(e) => setSettings({ ...settings, kellyFraction: e.target.value })} />
            </label>
            <label>Sniper deadline
              <input className="num" value="90 seconds" readOnly />
            </label>
            <button className="primary" type="submit">Save paper controls</button>
            <button className="ghost" type="button" onClick={() => post("/api/reset-bankroll")}>Reset paper bankroll</button>
          </form>
        </article>
        <article className="panel">
          <h3>Tuning History</h3>
          <div className="timeline">
            {(state?.tuningLog || []).map((row) => (
              <article key={row.id}>
                <strong>Gen {row.generation}</strong> · {row.mode} · {new Date(row.ts).toLocaleString()}
                <div className="muted">{row.reason}</div>
                <div className="num">
                  Accuracy {pct(row.before_accuracy)} → {pct(row.after_accuracy)} · PnL {money(row.before_pnl)} → {money(row.after_pnl)}
                </div>
              </article>
            ))}
            {!state?.tuningLog?.length && <div className="muted">Tuning generations will appear after the walk-forward run.</div>}
          </div>
        </article>
      </section>

      <p className="footer-note">
        Paper trading only. No real-money orders are sent. Live grading prefers Polymarket’s resolved Up/Down outcome and records Coinbase/Kraken BTC open and close for cross-check.
        Polymarket settles these markets on Chainlink BTC/USD 60-second TWAP, so spot and official outcomes can disagree on tight windows. Walk-forward metrics are isolated from live paper results.
        {state?.backtestSummary ? ` Backtest source: ${state.backtestSummary.candleSource}, ${state.backtestSummary.windows} windows.` : ""}
      </p>
    </div>
  );
}

function FragmentRow({ row, open, onToggle }) {
  return (
    <>
      <tr>
        <td>
          <div>{windowLabel(row.window_start)}</div>
          <a href={row.polymarket_url} target="_blank" rel="noreferrer">{row.slug}</a>
        </td>
        <td><VoteBadge vote={row.ensemble_call || "—"} /></td>
        <td>{row.conviction_tier ? <span className="chip">{row.conviction_tier}</span> : "—"}</td>
        <td className="num">{row.ensemble_call === "SKIP" || row.ensemble_call === "PASS" || row.entry_price == null ? "—" : `${(row.entry_price * 100).toFixed(1)}¢`}</td>
        <td className="num">{row.actual_outcome || "—"}</td>
        <td>
          <span className={`chip ${row.result === "WIN" ? "up" : row.result === "LOSS" ? "down" : "skip"}`}>
            {row.result === "WIN" ? "CORRECT (WIN)" : row.result === "LOSS" ? "WRONG (LOSS)" : row.result}
          </span>
          {row.resolution_source === "polymarket_official" ? <div className="muted">Official Polymarket Verified</div> : null}
          {row.resolution_source === "chainlink_spot_fallback" ? <div className="muted">Chainlink/spot fallback</div> : null}
          {row.status !== "resolved" ? <div className="muted">Resolution pending</div> : null}
        </td>
        <td className="num">{row.pnl == null ? "—" : money(row.pnl)}</td>
        <td><button className="expand" onClick={onToggle}>{open ? "Hide" : "Votes"}</button></td>
      </tr>
      {open && (
        <tr>
          <td colSpan={9}>
            <div className="vote-detail">
              {(row.votes || []).map((vote) => (
                <article key={vote.id}>
                  <strong>{vote.name}</strong> <VoteBadge vote={vote.call || vote.vote} />
                  <div className="muted">{vote.rationale}</div>
                </article>
              ))}
            </div>
            <div className="muted">
              actual_outcome {row.actual_outcome || "—"} · is_correct {row.is_correct == null ? "null" : String(row.is_correct)} · resolution_source {row.resolution_source || "pending"} · spot {row.spot_outcome || "—"}
              {row.skip_reason ? ` · ${row.skip_reason}` : ""}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
