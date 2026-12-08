// Map layers: each turns the per-profile season data into an RGBA colour per grid cell.

import { SECTORS, type SeasonIndex } from "../../shared/data-format.ts";
import type { Terrain } from "./data.ts";

export type LayerId = "photo" | "depth" | "newsnow" | "slope" | "concern";

export interface LegendItem {
  color: string;
  label: string;
}

export interface LayerDef {
  id: LayerId;
  name: string;
  legendTitle: string;
  legend: LegendItem[];
  note?: string;
}

export const CONCERN_COLORS = ["#c9d1d6", "#9db89b", "#f0b23e", "#e4570f"];
export const CONCERN_NAMES = ["no data", "low", "moderate", "high"];

const DEPTH_STOPS: [number, string][] = [
  [1, "#e4eef5"],
  [50, "#a9c9de"],
  [100, "#6fa1c4"],
  [200, "#3f74a0"],
  [300, "#24476b"],
];
const NEW_SNOW_STOPS: [number, string][] = [
  [1, "#efe9f7"],
  [10, "#d2c2ea"],
  [30, "#a58ad2"],
  [60, "#7451b0"],
  [100, "#4b2d80"],
];
const SLOPE_CLASSES: [number, string, string][] = [
  [30, "#f4e04d", "30–35°"],
  [35, "#f19a2e", "35–40°"],
  [40, "#d7301f", "40–45°"],
  [45, "#7b3294", "over 45°"],
];

export const LAYERS: LayerDef[] = [
  { id: "photo", name: "Photo", legendTitle: "Aerial photo", legend: [], note: "swisstopo SWISSIMAGE (summer imagery)" },
  {
    id: "depth",
    name: "Snow depth",
    legendTitle: "Snow depth",
    legend: DEPTH_STOPS.map(([v, c]) => ({ color: c, label: `${v === 1 ? "0" : v} cm` })),
  },
  {
    id: "newsnow",
    name: "New snow",
    legendTitle: "New snow, last 3 days",
    legend: NEW_SNOW_STOPS.map(([v, c]) => ({ color: c, label: `${v === 1 ? "0" : v} cm` })),
    note: "Measured at each station's flat field, interpolated by elevation",
  },
  {
    id: "slope",
    name: "Slope angle",
    legendTitle: "Slope angle",
    legend: SLOPE_CLASSES.map(([, c, l]) => ({ color: c, label: l })),
    note: "Most avalanches release on slopes steeper than 30°",
  },
  {
    id: "concern",
    name: "Model concern",
    legendTitle: "Model concern on slopes over 30°",
    legend: [1, 2, 3].map((k) => ({ color: CONCERN_COLORS[k], label: CONCERN_NAMES[k] })),
    note: "Faded on 25–30° slopes. Not the avalanche danger level.",
  },
];

function hexToRgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function ramp(stops: [number, string][]): (v: number) => [number, number, number] {
  const rgb = stops.map(([v, c]) => [v, ...hexToRgb(c)] as const);
  return (v: number) => {
    if (v <= rgb[0][0]) return [rgb[0][1], rgb[0][2], rgb[0][3]];
    for (let k = 1; k < rgb.length; k++) {
      if (v <= rgb[k][0]) {
        const t = (v - rgb[k - 1][0]) / (rgb[k][0] - rgb[k - 1][0]);
        return [0, 1, 2].map((c) => rgb[k - 1][c + 1] + t * (rgb[k][c + 1] - rgb[k - 1][c + 1])) as [number, number, number];
      }
    }
    const last = rgb[rgb.length - 1];
    return [last[1], last[2], last[3]];
  };
}

const depthRamp = ramp(DEPTH_STOPS);
const newSnowRamp = ramp(NEW_SNOW_STOPS);
const slopeRgb = SLOPE_CLASSES.map(([, c]) => hexToRgb(c));
const concernRgb = CONCERN_COLORS.map(hexToRgb);

/** profiles[stationIndex][sector] -> index into SeasonIndex.profiles */
export function profileLookup(terrain: Terrain, season: SeasonIndex): number[][] {
  return terrain.meta.stations.map((s) =>
    SECTORS.map((_, k) => {
      const i = season.profiles.findIndex((p) => p.station === s.code && p.sector === k);
      if (i < 0) throw new Error(`Season ${season.season} has no profile for ${s.code} ${SECTORS[k]}`);
      return i;
    }),
  );
}

/** The station whose profile a cell uses for layers and stability: the nearer one in elevation. */
export function primaryStation(t: Terrain, cell: number): number {
  return t.weight[cell] < 128 ? t.stationLo[cell] : t.stationHi[cell];
}

/**
 * Fill `out` (RGBA, rows bottom-up to match a WebGL texture) for the given layer and date.
 * Alpha 0 shows the aerial photo underneath.
 */
export function paintLayer(
  out: Uint8Array,
  layer: LayerId,
  t: Terrain,
  season: SeasonIndex | null,
  lookup: number[][] | null,
  dateIdx: number,
): void {
  const { width: w, height: h } = t.meta;
  out.fill(0);
  if (layer === "photo") return;
  const stations = t.meta.stations;
  const hn72 = season ? stations.map((s) => season.hn72[s.code]?.[dateIdx] ?? 0) : [];

  for (let y = 0; y < h; y++) {
    const row = (h - 1 - y) * w;
    for (let x = 0; x < w; x++) {
      const cell = y * w + x;
      const o = (row + x) * 4;
      const slope = t.slope[cell];
      let rgb: [number, number, number] | null = null;
      let a = 0;

      if (layer === "slope") {
        let k = -1;
        for (let c = SLOPE_CLASSES.length - 1; c >= 0; c--) if (slope >= SLOPE_CLASSES[c][0]) { k = c; break; }
        if (k >= 0) { rgb = slopeRgb[k]; a = 200; }
      } else if (season && lookup) {
        const sec = t.sector[cell];
        const lo = t.stationLo[cell];
        const hi = t.stationHi[cell];
        const wgt = t.weight[cell] / 255;
        if (layer === "depth") {
          const v = (1 - wgt) * season.hs[lookup[lo][sec]][dateIdx] + wgt * season.hs[lookup[hi][sec]][dateIdx];
          if (v >= 1) { rgb = depthRamp(v); a = 215; }
        } else if (layer === "newsnow") {
          const v = (1 - wgt) * hn72[lo] + wgt * hn72[hi];
          if (v >= 1) { rgb = newSnowRamp(v); a = 215; }
        } else if (layer === "concern") {
          if (slope >= 25) {
            const level = season.concern[lookup[primaryStation(t, cell)][sec]][dateIdx];
            if (level > 0) { rgb = concernRgb[level]; a = slope >= 30 ? 215 : 90; }
          }
        }
      }
      if (rgb) {
        out[o] = rgb[0];
        out[o + 1] = rgb[1];
        out[o + 2] = rgb[2];
        out[o + 3] = a;
      }
    }
  }
}
