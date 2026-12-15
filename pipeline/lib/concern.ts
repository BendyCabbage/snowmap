// Turn one simulated SNOWPACK profile (plus recent weather) into a model concern score with
// plain-language reasons. Every input comes from SNOWPACK output or SLF's instability model
// (lib/instability.ts); the thresholds below only decide how to summarise it.
//
// The score runs continuously from 1.0 to 3.0 (0 = no data or too little snow). It rounds to the
// concern level: under 1.5 low, 1.5 to under 2.5 moderate, 2.5 and up high. Each indicator maps to
// a score through a ramp that crosses 1.5 at its "moderate" threshold and 2.5 at its "high" one,
// and the profile takes the highest, so the levels are the same as thresholding each indicator.
//
// This is deliberately NOT the European avalanche danger scale and must never be presented as
// one. It says "the model sees a problem on slopes like this", nothing more. The decimals show
// where within a level the model sits; they are not more certain than the level itself.

import { GRAIN_NAMES, isPersistentGrain, primaryGrain, type ProfileSnapshot } from "./pro.ts";

export type ConcernLevel = 0 | 1 | 2 | 3; // 0 no data / too little snow, 1 low, 2 moderate, 3 high

export interface ProblemContext {
  hn24: number; // cm new snow in 24 h (flat field)
  hn72: number; // cm new snow in 72 h (flat field)
  maxLwc24: number; // kg/m2 max liquid water in the snowpack over the last 24 h
  isSlope: boolean;
  drift72: number; // max of SNOWPACK's 24 h drift index over the last 3 days (flat field), cm
  drift168: number; // the same over the last 7 days
  transportDir: number | null; // where the snow-transporting wind came from over 7 days, degrees
  isWindward: boolean; // this slope faces into that wind (within 45°), so it was scoured, not loaded
}

export interface Concern {
  level: ConcernLevel;
  /** 1.0..3.0, two decimals; 0 when level is 0. */
  score: number;
  problems: string[]; // short tags: "new snow", "wind slab", "persistent weak layer", "weak layer", "wet snow"
  reasons: string[]; // human-readable explanations
  weakLayer: null | {
    depth: number; // cm below the surface
    grain: string;
    pUnstable: number; // SLF instability model, 0..1
    sk38: number;
    ccl: number | null;
    persistent: boolean;
  };
}

const MIN_HS_CM = 10;

// Thresholds (cm, kg/m2 or P_unstable): where each indicator reaches moderate and high. Kept
// together so they are easy to review; pipeline/validate.ts scores them against SLF bulletins.
export interface Thresholds {
  rfModerate: number;
  rfHigh: number;
  rfMinDepth: number;
  rfMaxDepth: number;
  newSnowModerate: number;
  newSnowHigh: number;
  driftModerate: number;
  driftHigh: number;
  wetLwc: number;
}

// Tuned on 2025-26 against SLF bulletins and checked on 2026-27 (docs/validation.md). rfHigh is
// above the instability model's own "unstable" threshold (0.77, Mayer et al. 2022): with 0.77,
// many slopes came out high on days SLF rated low, and 0.85 agreed better in both seasons. The
// grid also wanted new snow at 40 / 70 cm; that is not taken, because it halves new snow
// detection for little gain.
export const THRESHOLDS: Thresholds = {
  rfModerate: 0.5, // P_unstable of the least stable layer in the depth window
  rfHigh: 0.85,
  rfMinDepth: 10, // cm; the layer must be at least this far down to have a slab on it
  rfMaxDepth: 150, // and shallow enough for a skier to affect
  newSnowModerate: 20, // HN72, cm
  newSnowHigh: 40,
  driftModerate: 0.25, // cm, SNOWPACK drift index at any time in the last 7 days
  driftHigh: 10, // cm, in the last 3 days
  wetLwc: 6, // kg/m2
};

/** Piecewise-linear through (x, score) points with increasing x, flat beyond the ends. */
function ramp(x: number, pts: [number, number][]): number {
  if (!(x > pts[0][0])) return pts[0][1];
  for (let k = 1; k < pts.length; k++) {
    const [x1, y1] = pts[k];
    if (x <= x1) {
      const [x0, y0] = pts[k - 1];
      return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
    }
  }
  return pts[pts.length - 1][1];
}

const MODERATE = 1.5;
const HIGH = 2.5;
const BELOW_HIGH = 2.4; // ceiling for indicators that on their own only ever meant moderate

function levelOf(score: number): ConcernLevel {
  return score >= HIGH ? 3 : score >= MODERATE ? 2 : 1;
}

function grainName(gt: number): string {
  return gt === 772 ? "melt-freeze crust" : (GRAIN_NAMES[primaryGrain(gt)]?.[1] ?? `code ${gt}`);
}

export function assessConcern(p: ProfileSnapshot, ctx: ProblemContext, th: Thresholds = THRESHOLDS): Concern {
  const out: Concern = { level: 0, score: 0, problems: [], reasons: [], weakLayer: null };
  if (p.hs < MIN_HS_CM) {
    out.reasons.push(`Less than ${MIN_HS_CM} cm of snow.`);
    return out;
  }
  let score = 1;

  // 1. Least stable layer by SLF's instability model, within skier reach.
  let k = -1;
  p.layers.forEach((l, i) => {
    const depth = p.hs - l.top;
    const pu = p.pUnstable[i];
    if (depth >= th.rfMinDepth && depth <= th.rfMaxDepth && Number.isFinite(pu) && (k < 0 || pu > p.pUnstable[k])) k = i;
  });
  if (k >= 0) {
    const L = p.layers[k];
    const pu = p.pUnstable[k];
    const depth = p.hs - L.top;
    const persistent = isPersistentGrain(L.gt);
    const grain = grainName(L.gt);
    out.weakLayer = { depth, grain, pUnstable: pu, sk38: L.sk38, ccl: L.ccl, persistent };
    const s = ramp(pu, [[0, 1], [th.rfModerate, MODERATE], [th.rfHigh, HIGH], [1, 3]]);
    score = Math.max(score, s);
    if (s >= MODERATE) {
      out.problems.push(persistent ? "persistent weak layer" : "weak layer");
      out.reasons.push(
        `SLF's instability model gives the buried ${grain} ${depth.toFixed(0)} cm down ${pu.toFixed(2)} on a 0–1 scale ` +
          "(its authors count 0.77 and up as unstable).",
      );
    } else {
      out.reasons.push(`SLF's instability model finds no clearly unstable layer (least stable ${pu.toFixed(2)} on a 0–1 scale).`);
    }
  } else {
    out.reasons.push("No layer in skier reach that the instability model could assess.");
  }

  // 2. New snow.
  const sNew = ramp(ctx.hn72, [[0, 1], [th.newSnowModerate, MODERATE], [th.newSnowHigh, HIGH], [th.newSnowHigh * 1.5, 3]]);
  score = Math.max(score, sNew);
  if (sNew >= MODERATE) {
    out.problems.push("new snow");
    out.reasons.push(`${ctx.hn72.toFixed(0)} cm of new snow in the last 3 days.`);
  }

  // 3. Wind slab. SNOWPACK's drift index says how much snow the wind could move at the station;
  // slopes facing into the transporting wind are scoured rather than loaded. Station winds are
  // channelled by the local terrain, so the direction is rough and this is a weak indicator.
  if (ctx.isSlope && !ctx.isWindward) {
    let sWind = ramp(ctx.drift168, [[0, 1], [th.driftModerate, MODERATE], [th.driftHigh, BELOW_HIGH]]);
    if (ctx.drift72 >= th.driftHigh) sWind = Math.max(sWind, ramp(ctx.drift72, [[th.driftHigh, HIGH], [th.driftHigh * 2, 3]]));
    score = Math.max(score, sWind);
    if (sWind >= MODERATE) {
      out.problems.push("wind slab");
      out.reasons.push(
        `Wind moved snow at the station in the last 7 days (drift index up to ${ctx.drift168.toFixed(0)} cm), ` +
          "and this slope does not face into that wind, so fresh wind slabs are possible.",
      );
    }
  }

  // 4. Wet snow.
  const sWet = ramp(ctx.maxLwc24, [[0, 1], [th.wetLwc, MODERATE], [th.wetLwc * 2, BELOW_HIGH]]);
  score = Math.max(score, sWet);
  if (sWet >= MODERATE) {
    out.problems.push("wet snow");
    out.reasons.push(`Liquid water in the snowpack in the last 24 h (${ctx.maxLwc24.toFixed(1)} kg/m²).`);
  }

  // Round first, so the level always matches the score people see.
  out.score = Math.round(score * 100) / 100;
  out.level = levelOf(out.score);
  return out;
}
