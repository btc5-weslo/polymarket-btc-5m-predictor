import { brier, clamp, logistic, logit, studentTCdf } from "./indicators.mjs";

export const SPECIALIST_IDS = ["strike", "trajectory", "smartmoney", "crossvenue", "volregime"];

export const FEATURE_KEYS = [
  "logitStrike",
  "logitTrajectory",
  "logitSmart",
  "logitFlow",
  "logitRegime",
  "strikeTrend",
  "trajectoryTrend",
  "regimeRevert",
  "disagreement",
  "z90",
  "marketMissing",
];

export function studentDigital({ spot, strike, sigma1m, df = 5, mu1m = 0, secondsLeft = 210 }) {
  if (!(spot > 0) || !(strike > 0)) {
    return { fairUp: 0.5, zScore: 0, sigmaRemain: null, df };
  }
  const minutesLeft = Math.max(secondsLeft, 1) / 60;
  const sigma = Math.max(sigma1m || 0.0008, 1e-6);
  const sigmaRemain = sigma * Math.sqrt(minutesLeft);
  const z = (Math.log(spot / strike) + mu1m * minutesLeft) / sigmaRemain;
  return {
    fairUp: clamp(studentTCdf(z, df), 0.02, 0.98),
    zScore: z,
    sigmaRemain,
    df,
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
  for (let j = 0; j < dim; j++) stds[j] = Math.sqrt(stds[j] / Math.max(1, vectors.length - 1)) || 1;
  return { means, stds };
}

export function scaleVector(vector, scaler) {
  return vector.map((value, j) => (value - scaler.means[j]) / scaler.stds[j]);
}

export function fitLogistic(samples, { l2 = 2.4, lr = 0.16, epochs = 180 } = {}) {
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

export function brierSkill(rows, probOf) {
  if (!rows.length) return 0;
  const score = rows.reduce((sum, row) => sum + brier(probOf(row), row.outcome === "UP"), 0) / rows.length;
  return 1 - score / 0.25;
}

function skillMap(rows, omit = null) {
  const skills = {};
  for (const id of SPECIALIST_IDS) {
    if (id === omit) {
      skills[id] = 0;
      continue;
    }
    const bss = brierSkill(rows, (row) => row.botProbs?.[id] ?? 0.5);
    skills[id] = Math.max(0, bss);
  }
  const peak = Math.max(...Object.values(skills), 0);
  if (!(peak > 0)) skills.strike = 1;
  return skills;
}

function applySkills(features, skills) {
  const peak = Math.max(...SPECIALIST_IDS.map((id) => skills[id] || 0), 1e-6);
  const scale = {
    logitStrike: (skills.strike || 0) / peak,
    logitTrajectory: (skills.trajectory || 0) / peak,
    logitSmart: (skills.smartmoney || 0) / peak,
    logitFlow: (skills.crossvenue || 0) / peak,
    logitRegime: (skills.volregime || 0) / peak,
    strikeTrend: (skills.strike || 0) / peak,
    trajectoryTrend: (skills.trajectory || 0) / peak,
    regimeRevert: (skills.volregime || 0) / peak,
  };
  return features.map((value, idx) => {
    const key = FEATURE_KEYS[idx];
    return key in scale ? value * scale[key] : value;
  });
}

export function featureVector(ctx, specialists) {
  const byId = Object.fromEntries((specialists || []).map((bot) => [bot.id, bot]));
  const probs = SPECIALIST_IDS.map((id) => byId[id]?.probability ?? 0.5);
  const mean = probs.reduce((a, b) => a + b, 0) / probs.length;
  const disagreement = Math.sqrt(probs.reduce((a, p) => a + (p - mean) ** 2, 0) / probs.length);
  const trendTrust = byId.volregime?.keyMetrics?.trendTrust ?? 0.5;
  const reversionTrust = byId.volregime?.keyMetrics?.reversionTrust ?? 0.5;
  const strikeLogit = logit(byId.strike?.probability ?? 0.5);
  const trajectoryLogit = logit(byId.trajectory?.probability ?? 0.5);
  const regimeLogit = logit(byId.volregime?.probability ?? 0.5);
  return [
    strikeLogit,
    trajectoryLogit,
    logit(byId.smartmoney?.probability ?? 0.5),
    logit(byId.crossvenue?.probability ?? 0.5),
    regimeLogit,
    strikeLogit * trendTrust,
    trajectoryLogit * trendTrust,
    regimeLogit * reversionTrust,
    disagreement,
    byId.strike?.keyMetrics?.z90 ?? 0,
    ctx?.polyUp == null ? 1 : 0,
  ];
}

function stackedProb(row, model) {
  const scaled = scaleVector(applySkills(row.features, model.skills), model.scaler);
  const logitValue = rawLogit(scaled, model);
  const temperature = model.temperature > 0 ? model.temperature : 1;
  return clamp(logistic(logitValue / temperature), 0.02, 0.98);
}

function blendProb(stack, row, blend) {
  if (!blend?.specialistId || !(blend.alpha > 0)) return stack;
  const specialist = row.botProbs?.[blend.specialistId] ?? 0.5;
  return clamp((1 - blend.alpha) * stack + blend.alpha * specialist, 0.02, 0.98);
}

function scoreRows(rows, probOf) {
  let wins = 0;
  let brierSum = 0;
  for (const row of rows) {
    const p = probOf(row);
    const call = p >= 0.5 ? "UP" : "DOWN";
    if (call === row.outcome) wins += 1;
    brierSum += brier(p, row.outcome === "UP");
  }
  return {
    accuracy: rows.length ? wins / rows.length : null,
    brier: rows.length ? brierSum / rows.length : null,
  };
}

function matchesEverySpecialist(candidate, specialists) {
  return specialists.every(
    (specialist) => candidate.accuracy + 1e-12 >= specialist.accuracy && candidate.brier <= specialist.brier + 1e-12
  );
}

function chooseBlend(holdRows, model, omit = null) {
  const specialists = SPECIALIST_IDS.filter((id) => id !== omit).map((id) => ({
    id,
    ...scoreRows(holdRows, (row) => row.botProbs?.[id] ?? 0.5),
  }));
  const stack = { id: "stack", alpha: 0, ...scoreRows(holdRows, (row) => stackedProb(row, model)) };
  const candidates = [
    stack,
    ...specialists.map((specialist) => ({ ...specialist, alpha: 1 })),
  ];
  const eligible = candidates.filter((candidate) => matchesEverySpecialist(candidate, specialists));
  const pool = eligible.length ? eligible : candidates;
  pool.sort((a, b) => a.brier - b.brier || b.accuracy - a.accuracy || (a.id === "stack" ? -1 : 1));
  const winner = pool[0];
  if (winner.id === "stack") {
    return { specialistId: null, alpha: 0, holdout: winner, best: specialists.slice().sort((a, b) => a.brier - b.brier)[0] };
  }
  return {
    specialistId: winner.id,
    alpha: 1,
    holdout: winner,
    best: specialists.find((specialist) => specialist.id === winner.id),
  };
}

export function predictMeta(features, meta, botProbs = null) {
  if (!meta?.weights || !meta?.scaler || !meta?.skills) return null;
  const row = { features, botProbs: botProbs || {} };
  const stack = stackedProb(row, meta);
  return {
    probUp: blendProb(stack, row, meta.blend),
    stackProb: stack,
  };
}

export function trainMetaModel(rows, { omit = null } = {}) {
  const usable = rows.filter(
    (row) => Array.isArray(row.features) && row.botProbs && (row.outcome === "UP" || row.outcome === "DOWN")
  );
  if (usable.length < 40) return null;
  const split = Math.max(24, Math.floor(usable.length * 0.75));
  const fitRows = usable.slice(0, split);
  const holdRows = usable.slice(split);
  const skills = skillMap(fitRows, omit);
  const scaledFit = fitRows.map((row) => applySkills(row.features, skills));
  const scaler = fitScaler(scaledFit);
  const samples = fitRows.map((row, idx) => ({
    x: scaleVector(scaledFit[idx], scaler),
    y: row.outcome === "UP" ? 1 : 0,
  }));
  const fitted = fitLogistic(samples);
  const calSource = holdRows.length >= 12 ? holdRows : fitRows;
  const draft = {
    scaler,
    bias: fitted.bias,
    weights: fitted.weights,
    skills,
    temperature: 1,
  };
  const logits = calSource.map((row) => rawLogit(scaleVector(applySkills(row.features, skills), scaler), draft));
  const labels = calSource.map((row) => (row.outcome === "UP" ? 1 : 0));
  const temperature = fitTemperature(logits, labels);
  const model = {
    featureKeys: FEATURE_KEYS,
    scaler,
    bias: fitted.bias,
    weights: fitted.weights,
    skills,
    temperature: temperature.temperature,
    calibrationNll: temperature.nll,
    calibration: "temperature",
    trainedOn: fitRows.length,
    calibratedOn: calSource.length,
    omit,
  };
  const blend = chooseBlend(calSource, model, omit);
  model.blend = { specialistId: blend.specialistId, alpha: blend.alpha };
  model.holdout = blend.holdout;
  return model;
}

export function skillWeights(skills) {
  const weights = {};
  let sum = 0;
  for (const id of SPECIALIST_IDS) {
    weights[id] = Math.max(0, skills?.[id] || 0);
    sum += weights[id];
  }
  if (!(sum > 0)) {
    weights.strike = 1;
    sum = 1;
  }
  for (const id of SPECIALIST_IDS) weights[id] = weights[id] / sum;
  return weights;
}

export function convictionTier({ sideProb }) {
  if (sideProb >= 0.75) return "A";
  if (sideProb >= 0.65) return "B";
  return "C";
}
