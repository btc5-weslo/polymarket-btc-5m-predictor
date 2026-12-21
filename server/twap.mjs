import { clamp, studentTCdf } from "./indicators.mjs";

export const TWAP_SECONDS = 60;

export function trimmedMean(values) {
  const nums = values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (!nums.length) return null;
  if (nums.length >= 4) {
    const inner = nums.slice(1, -1);
    return inner.reduce((sum, value) => sum + value, 0) / inner.length;
  }
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function candleTwapProxy(candle) {
  if (!candle) return null;
  const parts = [candle.o, candle.h, candle.l, candle.c].filter((value) => Number.isFinite(value) && value > 0);
  if (!parts.length) return null;
  return parts.reduce((sum, value) => sum + value, 0) / parts.length;
}

export function compositeMinuteTwap(venueCandles, boundaryTs) {
  const openTs = boundaryTs - TWAP_SECONDS;
  const prices = [];
  for (const candles of Object.values(venueCandles || {})) {
    const candle = (candles || []).find((row) => row.t === openTs);
    const proxy = candleTwapProxy(candle);
    if (proxy != null) prices.push(proxy);
  }
  return {
    price: trimmedMean(prices),
    venues: prices.length,
    source: prices.length ? "composite-1m-twap" : null,
  };
}

export function tradeTwap(trades, startTs, endTs) {
  const rows = (trades || [])
    .filter((trade) => trade.ts >= startTs && trade.ts <= endTs && trade.price > 0)
    .sort((a, b) => a.ts - b.ts);
  if (rows.length < 2) return null;
  let weighted = 0;
  let span = 0;
  for (let i = 0; i < rows.length; i++) {
    const nextTs = i + 1 < rows.length ? rows[i + 1].ts : endTs;
    const dt = Math.max(0, Math.min(endTs, nextTs) - Math.max(startTs, rows[i].ts));
    weighted += rows[i].price * dt;
    span += dt;
  }
  return span > 0 ? weighted / span : null;
}

export function sampleTwap(samples, startTs, endTs) {
  const rows = (samples || [])
    .filter((sample) => sample.ts >= startTs && sample.ts <= endTs && sample.price > 0)
    .sort((a, b) => a.ts - b.ts);
  if (rows.length < 8) return null;
  return tradeTwap(rows, startTs, endTs);
}

export function settlementVarianceSeconds(elapsedSec) {
  const elapsed = Math.max(0, Math.min(300, elapsedSec));
  if (elapsed < 240) return 240 - elapsed + TWAP_SECONDS / 3;
  const remaining = Math.max(1, 300 - elapsed);
  return remaining / 3;
}

export function twapDigital({ spot, strike, sigma1m, df = 5, elapsedSec = 90, partialTwap = null }) {
  if (!(spot > 0) || !(strike > 0)) {
    return { fairUp: 0.5, zScore: 0, sigmaRemain: null, varianceSeconds: null, expectedSettle: spot ?? null };
  }
  const sigma = Math.max(sigma1m || 0.0008, 1e-6);
  let expected = spot;
  let varianceSeconds = settlementVarianceSeconds(elapsedSec);
  if (elapsedSec >= 240 && partialTwap > 0) {
    const done = Math.max(1, elapsedSec - 240);
    const left = Math.max(0, 300 - elapsedSec);
    expected = (partialTwap * done + spot * left) / Math.max(1, done + left);
    varianceSeconds = left > 0 ? left / 3 : 1;
  }
  const sigmaRemain = sigma * Math.sqrt(Math.max(varianceSeconds, 1) / 60);
  const z = Math.log(expected / strike) / sigmaRemain;
  return {
    fairUp: clamp(studentTCdf(z, df), 0.02, 0.98),
    zScore: z,
    sigmaRemain,
    varianceSeconds,
    expectedSettle: expected,
  };
}

export function calibrateProb(probability, temperature = 1) {
  const p = clamp(probability, 0.02, 0.98);
  const t = temperature > 0 ? temperature : 1;
  const logit = Math.log(p / (1 - p));
  return clamp(1 / (1 + Math.exp(-logit / t)), 0.02, 0.98);
}
