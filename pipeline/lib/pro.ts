// Parser for SNOWPACK .pro profile time series (PRO format, SNOWPACK 3.7).
// Each record starts with "0500,<date>" and is followed by one line per quantity:
// "<code>,<count>,v1,v2,...". Element arrays run from the ground (index 0) to the surface.

import { readFileSync } from "node:fs";

export interface ProRecord {
  time: Date; // UTC (the run uses TIME_ZONE = 0)
  values: Map<string, number[]>;
}

function parseDate(s: string): Date {
  // "07.12.2026 06:00:00"
  const [d, t] = s.trim().split(" ");
  const [dd, mm, yyyy] = d.split(".");
  return new Date(`${yyyy}-${mm}-${dd}T${t}Z`);
}

export function readPro(path: string, keep?: (time: Date) => boolean): ProRecord[] {
  const text = readFileSync(path, "utf8");
  const data = text.slice(text.indexOf("[DATA]") + 6);
  const records: ProRecord[] = [];
  let current: ProRecord | null = null;
  for (const line of data.split("\n")) {
    if (line.length < 5) continue;
    const code = line.slice(0, 4);
    if (code === "0500") {
      const time = parseDate(line.slice(5));
      current = keep && !keep(time) ? null : { time, values: new Map() };
      if (current) records.push(current);
      continue;
    }
    if (!current) continue;
    const parts = line.split(",");
    current.values.set(code, parts.slice(2).map(Number));
  }
  return records;
}

export interface Layer {
  top: number; // cm above ground, top of layer
  thick: number; // cm
  rho: number; // kg/m3
  T: number; // °C
  lwc: number; // % by volume
  gt: number; // grain type, Swiss code F1F2F3 (772 = melt-freeze crust)
  gs: number; // grain size, mm
  hh: number; // hand hardness index, 1 (fist) .. 5 (knife), 6 = ice
  sk38: number; // skier stability index (6 = stable / not computed)
  ssi: number; // structural stability index
  ccl: number | null; // critical cut length, m
  age: number; // days
  sp: number; // sphericity, 0..1 (NaN if missing)
  vdr: number; // viscous deformation rate, 1e-6 s-1 (NaN if missing)
  shear: number; // shear strength, kPa (NaN if missing)
}

export interface ProfileSnapshot {
  time: Date;
  hs: number; // cm
  layers: Layer[]; // ground first
  stabilityClass: number; // 1 poor, 3 fair, 5 good, -1 not classified
  weakest: { zSk38: number; sk38: number; zSn38: number; sn38: number } | null;
  surfaceHoarMm: number | null;
  /** SLF instability model per layer (lib/instability.ts), filled in by loadSeasonData. */
  pUnstable: number[];
}

export function toSnapshot(rec: ProRecord): ProfileSnapshot {
  const v = (code: string) => rec.values.get(code) ?? [];
  const heights = v("0501");
  const n = heights.length;
  if (n === 0 || (n === 1 && heights[0] === 0)) {
    return { time: rec.time, hs: 0, layers: [], stabilityClass: -1, weakest: null, surfaceHoarMm: null, pUnstable: [] };
  }
  const rho = v("0502");
  const T = v("0503");
  const age = v("0505");
  const lwc = v("0506");
  const gs = v("0512");
  const gt = v("0513");
  const sk38 = v("0533");
  const hh = v("0534");
  const ssi = v("0604");
  const ccl = v("0606");
  const sp = v("0509");
  const vdr = v("0523");
  const shear = v("0601");
  // SNOWPACK writes -999 for values it could not compute.
  const val = (a: number[], i: number) => (a[i] === undefined || a[i] === -999 ? NaN : a[i]);
  const layers: Layer[] = [];
  for (let i = 0; i < n; i++) {
    const bottom = i === 0 ? 0 : heights[i - 1];
    const c = ccl[i];
    layers.push({
      top: heights[i],
      thick: heights[i] - bottom,
      rho: rho[i],
      T: T[i],
      lwc: lwc[i] ?? 0,
      gt: gt[i],
      gs: gs[i],
      hh: Math.abs(hh[i] ?? 0),
      sk38: sk38[i] ?? 6,
      ssi: ssi[i] ?? 6,
      ccl: c === undefined || c < 0 ? null : c,
      age: age[i] ?? 0,
      sp: val(sp, i),
      vdr: val(vdr, i),
      shear: val(shear, i),
    });
  }
  const s = v("0530"); // profile type, stability class, z_Sdef, Sdef, z_Sn38, Sn38, z_Sk38, Sk38
  const sh = v("0514"); // grain type, size (mm), density of surface hoar at the surface
  return {
    time: rec.time,
    hs: heights[n - 1],
    layers,
    stabilityClass: s.length >= 2 ? s[1] : -1,
    // SNOWPACK writes Sk38 = -999 (or the cap of 6) when it found no weak layer.
    weakest:
      s.length >= 8 && s[6] > 0 && s[7] > 0 && s[7] < 6
        ? { zSn38: s[4], sn38: s[5], zSk38: s[6], sk38: s[7] }
        : null,
    surfaceHoarMm: sh.length >= 2 && sh[0] === 660 && sh[1] > 0 ? sh[1] : null,
    pUnstable: [],
  };
}

/** Index of the layer containing height z (cm above ground). */
export function layerAt(layers: Layer[], z: number): number {
  for (let i = 0; i < layers.length; i++) if (z <= layers[i].top + 1e-6) return i;
  return layers.length - 1;
}

/** Primary grain shape (first digit of the Swiss code). 772 is a melt-freeze crust. */
export function primaryGrain(code: number): number {
  return Math.floor(code / 100);
}

export const GRAIN_NAMES: Record<number, [string, string]> = {
  1: ["PP", "precipitation particles (new snow)"],
  2: ["DF", "decomposing fragments"],
  3: ["RG", "rounded grains"],
  4: ["FC", "faceted crystals"],
  5: ["DH", "depth hoar"],
  6: ["SH", "surface hoar"],
  7: ["MF", "melt forms"],
  8: ["IF", "ice formations"],
  9: ["FCxr", "rounding facets"],
};

/** Persistent grain types: facets, depth hoar, surface hoar, rounding facets. */
export function isPersistentGrain(code: number): boolean {
  return [4, 5, 6, 9].includes(primaryGrain(code));
}
