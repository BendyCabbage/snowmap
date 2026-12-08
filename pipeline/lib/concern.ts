// Turn one simulated SNOWPACK profile (plus recent weather) into a model concern level with
// plain-language reasons. Every input comes from SNOWPACK output; the thresholds below only
// decide how to summarise it.
//
// This is deliberately NOT the European avalanche danger scale and must never be presented as
// one. It says "the model sees a problem on slopes like this", nothing more.

import { GRAIN_NAMES, isPersistentGrain, layerAt, primaryGrain, type ProfileSnapshot } from "./pro.ts";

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
  problems: string[]; // short tags: "new snow", "wind slab", "persistent weak layer", "wet snow"
  reasons: string[]; // human-readable explanations
  weakLayer: null | {
    depth: number; // cm below the surface
    grain: string;
    sk38: number;
    ccl: number | null;
    persistent: boolean;
  };
}

const MIN_HS_CM = 10;

// Thresholds (cm or kg/m2) and how SNOWPACK's stability classes map to concern levels. Kept
// together so they are easy to review; pipeline/validate.ts scores them against SLF bulletins.
export interface Thresholds {
  poorClassLevel: ConcernLevel;
  fairClassLevel: ConcernLevel;
  newSnowModerate: number;
  newSnowHigh: number;
  driftModerate: number;
  driftHigh: number;
  pwlMinSlab: number;
  pwlMaxDepth: number;
  pwlCcl: number;
  wetLwc: number;
}

// Tuned against SLF bulletins (docs/validation.md): new snow, drift and wet thresholds from the
// 2025-26 grid search, which also improved the 2026-27 check. The grid also wanted pwlCcl 0.2 and
// fair profiles as low; both are kept as they were because together they cut persistent weak
// layer detection from 61% to 41% for little gain, and missing a buried weak layer is the
// costlier mistake.
export const THRESHOLDS: Thresholds = {
  poorClassLevel: 3, // SNOWPACK stability class 1 (poor)
  fairClassLevel: 2, // class 3 (fair)
  newSnowModerate: 20, // HN72, cm
  newSnowHigh: 40,
  driftModerate: 0.25, // cm, SNOWPACK drift index at any time in the last 7 days
  driftHigh: 10, // cm, in the last 3 days
  pwlMinSlab: 15, // weak layer must be at least this deep to matter
  pwlMaxDepth: 150, // and shallow enough for a skier to affect
  pwlCcl: 0.4, // critical cut length below this means fractures propagate easily
  wetLwc: 6, // kg/m2
};

function bump(level: ConcernLevel, to: ConcernLevel): ConcernLevel {
  return (Math.max(level, to) as ConcernLevel);
}

export function assessConcern(p: ProfileSnapshot, ctx: ProblemContext, th: Thresholds = THRESHOLDS): Concern {
  const out: Concern = { level: 0, problems: [], reasons: [], weakLayer: null };
  if (p.hs < MIN_HS_CM) {
    out.reasons.push(`Less than ${MIN_HS_CM} cm of snow.`);
    return out;
  }

  // 1. SNOWPACK's own profile stability class (Schweizer & Bellaire), from SSI and Sk38.
  switch (p.stabilityClass) {
    case 1:
      out.level = th.poorClassLevel;
      out.reasons.push("SNOWPACK rates this profile's stability as poor.");
      break;
    case 3:
      out.level = th.fairClassLevel;
      out.reasons.push("SNOWPACK rates this profile's stability as fair.");
      break;
    case 5:
      out.level = 1;
      out.reasons.push("SNOWPACK rates this profile's stability as good.");
      break;
    default:
      out.level = 1;
      out.reasons.push("SNOWPACK could not classify this profile (often a shallow snowpack).");
  }

  // 2. Weakest layer, as located by SNOWPACK's skier stability index Sk38.
  if (p.weakest && p.layers.length > 0) {
    // Sk38 is computed at the boundary between two layers. Report whichever of the pair is the
    // likelier weak layer: a persistent grain type first, otherwise the softer one. (A crust
    // below the boundary is usually the bed surface, with facets on it the actual weak layer.)
    const below = layerAt(p.layers, p.weakest.zSk38);
    const above = Math.min(below + 1, p.layers.length - 1);
    const a = p.layers[above];
    const b = p.layers[below];
    const pickAbove =
      isPersistentGrain(a.gt) !== isPersistentGrain(b.gt) ? isPersistentGrain(a.gt) : a.hh < b.hh;
    const L = pickAbove ? a : b;
    const depth = p.hs - p.weakest.zSk38;
    const persistent = isPersistentGrain(L.gt);
    const grain = L.gt === 772 ? "melt-freeze crust" : (GRAIN_NAMES[primaryGrain(L.gt)]?.[1] ?? `code ${L.gt}`);
    out.weakLayer = { depth, grain, sk38: p.weakest.sk38, ccl: L.ccl, persistent };
    if (
      persistent &&
      depth >= th.pwlMinSlab &&
      depth <= th.pwlMaxDepth &&
      L.ccl !== null &&
      L.ccl < th.pwlCcl
    ) {
      out.level = bump(out.level, p.stabilityClass === 1 ? th.poorClassLevel : 2);
      out.problems.push("persistent weak layer");
      out.reasons.push(
        `Buried ${grain} ${depth.toFixed(0)} cm down with a critical cut length of ${L.ccl.toFixed(2)} m, ` +
          "so a fracture there could spread.",
      );
    }
  }

  // 3. New snow.
  if (ctx.hn72 >= th.newSnowHigh) {
    out.level = bump(out.level, 3);
    out.problems.push("new snow");
    out.reasons.push(`${ctx.hn72.toFixed(0)} cm of new snow in the last 3 days.`);
  } else if (ctx.hn72 >= th.newSnowModerate) {
    out.level = bump(out.level, 2);
    out.problems.push("new snow");
    out.reasons.push(`${ctx.hn72.toFixed(0)} cm of new snow in the last 3 days.`);
  }

  // 4. Wind slab. SNOWPACK's drift index says how much snow the wind could move at the station;
  // slopes facing into the transporting wind are scoured rather than loaded. Station winds are
  // channelled by the local terrain, so the direction is rough and this is a weak indicator.
  if (ctx.isSlope && !ctx.isWindward && ctx.drift168 >= th.driftModerate) {
    out.level = bump(out.level, ctx.drift72 >= th.driftHigh ? 3 : 2);
    out.problems.push("wind slab");
    out.reasons.push(
      `Wind moved snow at the station in the last 7 days (drift index up to ${ctx.drift168.toFixed(0)} cm), ` +
        "and this slope does not face into that wind, so fresh wind slabs are possible.",
    );
  }

  // 5. Wet snow.
  if (ctx.maxLwc24 >= th.wetLwc) {
    out.level = bump(out.level, 2);
    out.problems.push("wet snow");
    out.reasons.push(`Liquid water in the snowpack in the last 24 h (${ctx.maxLwc24.toFixed(1)} kg/m²).`);
  }

  return out;
}
