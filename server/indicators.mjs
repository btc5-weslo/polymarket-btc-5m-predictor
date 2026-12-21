export function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

export function mean(xs) {
  if (!xs.length) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  const v = xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

export function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function last(xs) {
  return xs.length ? xs[xs.length - 1] : null;
}

export function rsi(closes, period = 7) {
  if (closes.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

export function bollingerZ(closes, period = 20) {
  if (closes.length < 5) return 0;
  const slice = closes.slice(-Math.min(period, closes.length));
  const m = mean(slice);
  const s = stdev(slice) || 1e-9;
  return (slice[slice.length - 1] - m) / s;
}

export function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - prev.c), Math.abs(c.l - prev.c)));
  }
  const slice = trs.slice(-period);
  return mean(slice);
}

export function parkinsonVol(candles, period = 20) {
  const slice = candles.slice(-period).filter((c) => c.h > 0 && c.l > 0);
  if (!slice.length) return 0;
  const sum = slice.reduce((a, c) => a + Math.log(c.h / c.l) ** 2, 0);
  return Math.sqrt(sum / (slice.length * 4 * Math.log(2)));
}

export function efficiencyRatio(closes, period = 20) {
  if (closes.length < period + 1) return 0;
  const slice = closes.slice(-(period + 1));
  const net = Math.abs(slice[slice.length - 1] - slice[0]);
  let path = 0;
  for (let i = 1; i < slice.length; i++) path += Math.abs(slice[i] - slice[i - 1]);
  return path === 0 ? 0 : net / path;
}

export function roc(closes, period = 5) {
  if (closes.length < period + 1) return 0;
  const prev = closes[closes.length - 1 - period];
  if (!prev) return 0;
  return (closes[closes.length - 1] - prev) / prev;
}

export function vwap(candles) {
  let pv = 0;
  let vol = 0;
  for (const c of candles) {
    const typical = (c.h + c.l + c.c) / 3;
    pv += typical * (c.v || 0);
    vol += c.v || 0;
  }
  return vol ? pv / vol : candles.length ? candles[candles.length - 1].c : 0;
}

export function wickRatios(candle) {
  if (!candle) return { upper: 0, lower: 0, body: 0 };
  const range = Math.max(candle.h - candle.l, 1e-9);
  const body = Math.abs(candle.c - candle.o);
  const upper = candle.h - Math.max(candle.o, candle.c);
  const lower = Math.min(candle.o, candle.c) - candle.l;
  return { upper: upper / range, lower: lower / range, body: body / range };
}

export function logistic(x) {
  return 1 / (1 + Math.exp(-x));
}

export function brier(probUp, outcomeUp) {
  const p = clamp(probUp, 0.01, 0.99);
  const y = outcomeUp ? 1 : 0;
  return (p - y) ** 2;
}

export function logReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) out.push(Math.log(closes[i] / closes[i - 1]));
  }
  return out;
}

export function ewmaSigma(returns, lambda = 0.94) {
  if (!returns.length) return 0.0008;
  let variance = returns[0] ** 2;
  for (let i = 1; i < returns.length; i++) {
    variance = lambda * variance + (1 - lambda) * returns[i] ** 2;
  }
  return Math.sqrt(Math.max(variance, 1e-12));
}

export function autocorrelation(returns, lag = 1) {
  if (returns.length < lag + 4) return 0;
  const a = returns.slice(0, -lag);
  const b = returns.slice(lag);
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    const xa = a[i] - ma;
    const xb = b[i] - mb;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  const den = Math.sqrt(da * db);
  return den ? num / den : 0;
}

export function normCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

export function median(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}
