// SLF's random forest snow instability model (Mayer et al., 2022, The Cryosphere 16, 4593-4615),
// evaluated on our own SNOWPACK profiles. For each layer it gives P_unstable, the share of 400
// classification trees that vote "unstable" for a weak layer with this layer's properties and the
// slab above it. The authors read P_unstable >= 0.77 as unstable.
//
// The trees come from SLF's published model (MIT licence), converted to JSON by
// scripts/export-instability-model.py. The features below follow the authors' reference code
// (scripts/get_RF.py in their repository) line by line; keep them that way, because the trees
// were trained on exactly these definitions.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Layer } from "./pro.ts";
import { ROOT } from "./region.ts";

interface Tree {
  left: number[];
  right: number[];
  feature: number[];
  threshold: number[];
  p: number[]; // P_unstable at leaves
}

interface Forest {
  features: string[];
  trees: Tree[];
}

const FEATURES = ["viscdefrate", "rcflat", "sphericity", "grainsize", "penetrationdepth", "slab_rhogs"];

let forest: Forest | null = null;

function loadForest(): Forest {
  if (!forest) {
    const f = JSON.parse(readFileSync(join(ROOT, "pipeline", "models", "rf-instability.json"), "utf8")) as Forest;
    if (f.features.join() !== FEATURES.join()) throw new Error("rf-instability.json: unexpected feature order");
    forest = f;
  }
  return forest;
}

/** Mean vote of the forest for one feature vector, as scikit-learn's predict_proba. */
function predict(f: Forest, x: number[]): number {
  // scikit-learn compares float32 copies of the inputs with the split thresholds.
  const x32 = x.map(Math.fround);
  let sum = 0;
  for (const t of f.trees) {
    let n = 0;
    while (t.left[n] !== -1) n = x32[t.feature[n]] <= t.threshold[n] ? t.left[n] : t.right[n];
    sum += t.p[n];
  }
  return sum / f.trees.length;
}

/** Mean of `v` weighted by thickness over the layers above each layer; NaN for the top layer. */
function slabMean(v: number[], thick: number[]): number[] {
  const n = v.length;
  const out = new Array<number>(n).fill(NaN);
  let sv = 0;
  let st = 0;
  for (let i = n - 1; i > 0; i--) {
    sv += v[i] * thick[i];
    st += thick[i];
    out[i - 1] = sv / st;
  }
  return out;
}

/** Critical crack length for the flat (Richter et al., 2019), m. get_RF.py: rc_flat. */
function rcFlat(rho: number[], gs: number[], shear: number[], rhoSlab: number[]): number[] {
  const rhoIce = 917;
  const gs0 = 0.00125;
  const a = 4.6e-9;
  const b = -2;
  return rho.map((rhoWl, i) => {
    const tauP = shear[i] * 1000;
    const eprime = (5.07e9 * (rhoSlab[i] / rhoIce) ** 5.13) / (1 - 0.2 ** 2);
    const dslOverSigman = 1 / (9.81 * rhoSlab[i]);
    return Math.sqrt(a * ((rhoWl / rhoIce) * ((gs[i] * 0.001) / gs0)) ** b) * Math.sqrt(2 * tauP * eprime * dslOverSigman);
  });
}

/**
 * Skier penetration depth, m (Jamieson and Johnston 1998, with Bellaire's 0.8 factor), stopped by
 * a thick melt-freeze crust in the top 30 cm. get_RF.py: comp_pendepth, including its quirks.
 */
function penetrationDepth(top: number[], thick: number[], rho: number[], gt: number[], slopeDeg: number): number {
  let topCrust = 0;
  let thickCrust = 0;
  let rhoPk = 0;
  let dzPk = 1e-12;
  let crust = false;
  let eCrust = -999;
  const hs = top[top.length - 1];
  for (let e = top.length - 1; e >= 0 && hs - top[e] < 30; e--) {
    rhoPk += rho[e] * thick[e];
    dzPk += thick[e];
    if (!crust) {
      if (gt[e] === 772 && rho[e] > 500) {
        if (eCrust === -999) {
          eCrust = e;
          topCrust = top[e];
          thickCrust += thick[e];
        } else if (eCrust - e < 2) {
          thickCrust += thick[e];
          eCrust = e;
        }
      } else if (eCrust > 0) {
        if (thickCrust * Math.cos((slopeDeg * Math.PI) / 180) > 3) {
          crust = true;
        } else {
          eCrust = -999;
          topCrust = 0;
          thickCrust = 0;
        }
      }
    }
  }
  rhoPk /= dzPk;
  return Math.min((0.8 * 43.3) / rhoPk, (hs - topCrust) / 100);
}

/**
 * P_unstable for each layer, ground first. The top layer has no slab, so it gets NaN, as does any
 * layer with a value SNOWPACK could not compute (scikit-learn would refuse it too).
 */
export function instability(layers: Layer[], slopeDeg: number): number[] {
  const n = layers.length;
  if (n < 2) return layers.map(() => NaN);
  const f = loadForest();
  const top = layers.map((l) => l.top);
  const thick = layers.map((l) => l.thick);
  const rho = layers.map((l) => l.rho);
  const gs = layers.map((l) => l.gs);
  const rhoSlab = slabMean(rho, thick);
  const rc = rcFlat(rho, gs, layers.map((l) => l.shear), rhoSlab);
  const pen = penetrationDepth(top, thick, rho, layers.map((l) => l.gt), slopeDeg);
  // <rho/gs>_slab = sum(rho / gs * thick) / sum(thick) over the layers above.
  const slabRhoGs = slabMean(rho.map((r, i) => r / gs[i]), thick);
  return layers.map((l, i) => {
    if (i === n - 1) return NaN;
    const x = [l.vdr, rc[i], l.sp, l.gs, pen, slabRhoGs[i]];
    return x.every(Number.isFinite) ? predict(f, x) : NaN;
  });
}
