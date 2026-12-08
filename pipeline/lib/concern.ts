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
  windLoad72: number; // cm extra snow depth gained on this slope vs the flat field in 72 h
  maxLwc24: number; // kg/m2 max liquid water in the snowpack over the last 24 h
  isSlope: boolean;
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

// Thresholds (cm or kg/m2). Kept together so they are easy to review and tune.
export const THRESHOLDS = {
  newSnowModerate: 30, // HN72
  newSnowHigh: 50,
  windLoadModerate: 10, // extra cm on the slope vs flat in 72 h
  windLoadHigh: 25,
  pwlMinSlab: 15, // weak layer must be at least this deep to matter
  pwlMaxDepth: 150, // and shallow enough for a skier to affect
  pwlCcl: 0.4, // critical cut length below this means fractures propagate easily
  wetLwc: 3,
} as const;

function bump(level: ConcernLevel, to: ConcernLevel): ConcernLevel {
  return (Math.max(level, to) as ConcernLevel);
}

export function assessConcern(p: ProfileSnapshot, ctx: ProblemContext): Concern {
  const out: Concern = { level: 0, problems: [], reasons: [], weakLayer: null };
  if (p.hs < MIN_HS_CM) {
    out.reasons.push(`Less than ${MIN_HS_CM} cm of snow.`);
    return out;
  }

  // 1. SNOWPACK's own profile stability class (Schweizer & Bellaire), from SSI and Sk38.
  switch (p.stabilityClass) {
    case 1:
      out.level = 3;
      out.reasons.push("SNOWPACK rates this profile's stability as poor.");
      break;
    case 3:
      out.level = 2;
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
      depth >= THRESHOLDS.pwlMinSlab &&
      depth <= THRESHOLDS.pwlMaxDepth &&
      L.ccl !== null &&
      L.ccl < THRESHOLDS.pwlCcl
    ) {
      out.level = bump(out.level, p.stabilityClass === 1 ? 3 : 2);
      out.problems.push("persistent weak layer");
      out.reasons.push(
        `Buried ${grain} ${depth.toFixed(0)} cm down with a critical cut length of ${L.ccl.toFixed(2)} m, ` +
          "so a fracture there could spread.",
      );
    }
  }

  // 3. New snow.
  if (ctx.hn72 >= THRESHOLDS.newSnowHigh) {
    out.level = bump(out.level, 3);
    out.problems.push("new snow");
    out.reasons.push(`${ctx.hn72.toFixed(0)} cm of new snow in the last 3 days.`);
  } else if (ctx.hn72 >= THRESHOLDS.newSnowModerate) {
    out.level = bump(out.level, 2);
    out.problems.push("new snow");
    out.reasons.push(`${ctx.hn72.toFixed(0)} cm of new snow in the last 3 days.`);
  }

  // 4. Wind loading: SNOWPACK moves eroded snow from the windward to the lee virtual slope.
  if (ctx.isSlope && ctx.windLoad72 >= THRESHOLDS.windLoadModerate) {
    out.level = bump(out.level, ctx.windLoad72 >= THRESHOLDS.windLoadHigh ? 3 : 2);
    out.problems.push("wind slab");
    out.reasons.push(`About ${ctx.windLoad72.toFixed(0)} cm more snow than the flat field in 3 days: wind-loaded.`);
  }

  // 5. Wet snow.
  if (ctx.maxLwc24 >= THRESHOLDS.wetLwc) {
    out.level = bump(out.level, 2);
    out.problems.push("wet snow");
    out.reasons.push(`Liquid water in the snowpack in the last 24 h (${ctx.maxLwc24.toFixed(1)} kg/m²).`);
  }

  return out;
}
