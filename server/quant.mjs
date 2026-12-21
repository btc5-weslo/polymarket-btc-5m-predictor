import { clamp, logistic, normCdf } from "./indicators.mjs";

export const FEATURE_KEYS = [
  "zScore",
  "phiEdge",
  "marketEdge",
  "intraMoveZ",
  "accelZ",
  "mom1z",
  "mom3z",
  "mom5z",
  "mom15z",
  "flowScore",
  "leadLag",
  "reversionScore",
  "efficiency",
  "autocorr",
  "clobImbalance",
  "oddsDrift",
  "marketMissing",
];

export function digitalFairValue({ spot, strike, sigma1m, mu1m = 0, secondsLeft = 210 }) {
  if (!(spot > 0) || !(strike > 0)) {
    return { fairUp: 0.5, d2: 0, zScore: 0, sigmaRemain: null, tau: secondsLeft / 300 };
  }
  const tau = clamp(secondsLeft / 300, 1 / 300, 1);
  const minutesLeft = Math.max(secondsLeft, 1) / 60;
  const sigma = Math.max(sigma1m || 0.0008, 1e-6);
  const sigmaRemain = sigma * Math.sqrt(minutesLeft);
  const d2 = (Math.log(spot / strike) + mu1m * minutesLeft) / sigmaRemain;
  return {
    fairUp: clamp(normCdf(d2), 0.02, 0.98),
    d2,
    zScore: d2,
    sigmaRemain,
    tau,
  };
}

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export function fitScaler(vectors) {
  const dim = vectors[0]?.length || 0;
  const means = Array(dim).fill(0);
  const stds = Array(dim).fill(1);
  if (!vectors.length) return { means, stds };
  for (const row of vectors) {
    for (let j = 0; j < dim; j++) means[j] += row[j];
  }
  for (let j = 0; j < dim; j++) means[j] /= vectors.length;
  for (const row of vectors) {
    for (let j = 0; j < dim; j++) stds[j] += (row[j] - means[j]) ** 2;
  }
  for (let j = 0; j < dim; j++) {
    stds[j] = Math.sqrt(stds[j] / Math.max(1, vectors.length - 1)) || 1;
  }
  return { means, stds };
}

export function scaleVector(vector, scaler) {
  return vector.map((value, j) => (value - scaler.means[j]) / scaler.stds[j]);
}

export function fitLogistic(samples, { l2 = 1.8, lr = 0.18, epochs = 140 } = {}) {
  const dim = samples[0]?.x.length || 0;
  const weights = Array(dim).fill(0);
  let bias = 0;
  if (!samples.length) return { bias, weights };
  for (let epoch = 0; epoch < epochs; epoch++) {
    const gradW = Array(dim).fill(0);
    let gradB = 0;
    for (const sample of samples) {
      const p = logistic(bias + dot(weights, sample.x));
      const err = p - sample.y;
      gradB += err;
      for (let j = 0; j < dim; j++) gradW[j] += err * sample.x[j];
    }
    const n = samples.length;
    bias -= lr * (gradB / n);
    for (let j = 0; j < dim; j++) weights[j] -= lr * (gradW[j] / n + l2 * weights[j]);
  }
  return { bias, weights };
}

export function rawLogit(vector, model) {
  return model.bias + dot(model.weights, vector);
}

export function fitPlatt(logits, labels) {
  let a = 1;
  let b = 0;
  if (!logits.length) return { a, b };
  for (let epoch = 0; epoch < 400; epoch++) {
    let gradA = 0;
    let gradB = 0;
    for (let i = 0; i < logits.length; i++) {
      const p = logistic(a * logits[i] + b);
      const err = p - labels[i];
      gradA += err * logits[i];
      gradB += err;
    }
    a -= 0.08 * (gradA / logits.length);
    b -= 0.08 * (gradB / logits.length);
  }
  return { a, b };
}

export function fitTemperature(logits, labels) {
  let bestT = 1;
  let bestNll = Infinity;
  if (!logits.length) return { temperature: 1, nll: null };
  for (let step = 5; step <= 300; step++) {
    const temperature = step / 100;
    let nll = 0;
    for (let i = 0; i < logits.length; i++) {
      const p = clamp(logistic(logits[i] / temperature), 1e-6, 1 - 1e-6);
      nll -= labels[i] * Math.log(p) + (1 - labels[i]) * Math.log(1 - p);
    }
    nll /= logits.length;
    if (nll < bestNll) {
      bestNll = nll;
      bestT = temperature;
    }
  }
  return { temperature: bestT, nll: bestNll };
}

export function predictMeta(features, meta) {
  if (!meta?.weights || !meta?.scaler) return null;
  const scaled = scaleVector(features, meta.scaler);
  const logit = rawLogit(scaled, meta);
  let calibrated = logit;
  if (meta.temperature > 0) calibrated = logit / meta.temperature;
  else if (meta.platt) calibrated = meta.platt.a * logit + meta.platt.b;
  return {
    logit,
    probUp: clamp(logistic(calibrated), 0.02, 0.98),
  };
}

export function featureVector(ctx, specialists) {
  const byId = Object.fromEntries((specialists || []).map((bot) => [bot.id, bot]));
  const poly = byId.polyedge?.keyMetrics || {};
  const mom = byId.momentum?.keyMetrics || {};
  const flow = byId.orderflow?.keyMetrics || {};
  const rev = byId.reversion?.keyMetrics || {};
  const reg = byId.regime?.keyMetrics || {};
  return [
    poly.zScore ?? 0,
    (poly.fairUp ?? 0.5) - 0.5,
    (ctx.polyUp ?? 0.5) - 0.5,
    mom.intraMoveZ ?? 0,
    mom.accelZ ?? 0,
    mom.mom1z ?? 0,
    mom.mom3z ?? 0,
    mom.mom5z ?? 0,
    mom.mom15z ?? 0,
    flow.score ?? 0,
    flow.leadLag ?? 0,
    rev.score ?? 0,
    reg.efficiency ?? 0,
    reg.autocorr ?? 0,
    poly.clobImbalance ?? 0,
    poly.drift ?? 0,
    ctx.polyUp == null ? 1 : 0,
  ];
}

export function trainMetaModel(rows) {
  const usable = rows.filter((row) => Array.isArray(row.features) && (row.outcome === "UP" || row.outcome === "DOWN"));
  if (usable.length < 40) return null;
  const split = Math.max(24, Math.floor(usable.length * 0.75));
  const fitRows = usable.slice(0, split);
  const calRows = usable.slice(split);
  const scaler = fitScaler(fitRows.map((row) => row.features));
  const samples = fitRows.map((row) => ({
    x: scaleVector(row.features, scaler),
    y: row.outcome === "UP" ? 1 : 0,
  }));
  const fitted = fitLogistic(samples);
  const calSource = calRows.length >= 12 ? calRows : fitRows;
  const logits = calSource.map((row) => rawLogit(scaleVector(row.features, scaler), fitted));
  const labels = calSource.map((row) => (row.outcome === "UP" ? 1 : 0));
  const platt = fitPlatt(logits, labels);
  const temperature = fitTemperature(logits, labels);
  return {
    featureKeys: FEATURE_KEYS,
    scaler,
    bias: fitted.bias,
    weights: fitted.weights,
    platt,
    temperature: temperature.temperature,
    calibrationNll: temperature.nll,
    calibration: "temperature",
    trainedOn: fitRows.length,
    calibratedOn: calSource.length,
  };
}

export function convictionTier({ sideProb, zScore, consensus }) {
  const strongZ = Math.abs(zScore || 0) >= 1.5;
  if (sideProb >= 0.75 || (sideProb >= 0.68 && strongZ && (consensus || 0) >= 0.7)) return "A";
  if (sideProb >= 0.6) return "B";
  return "C";
}
