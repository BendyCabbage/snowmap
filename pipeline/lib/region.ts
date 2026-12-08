import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface Region {
  id: string;
  name: string;
  bbox_lv95: { minE: number; minN: number; maxE: number; maxN: number };
  grid_resolution_m: number;
  imagery_px: number;
  stations: { code: string; note: string }[];
  virtual_slope_angle_deg: number;
  /** Metres of elevation difference one km of horizontal distance counts as, when matching cells to stations. */
  station_distance_penalty_m_per_km?: number;
  /** SLF warning regions to compare with and show, e.g. CH-5123 (Davos). */
  bulletin_regions?: string[];
  seasons: Record<string, { start: string; end: string | null }>;
}

export function loadRegion(): Region {
  return JSON.parse(readFileSync(join(ROOT, "config", "region.json"), "utf8"));
}

/** Season start/end as UTC dates. An open-ended season runs until now. */
export function seasonRange(region: Region, seasonId: string): { start: Date; end: Date } {
  const s = region.seasons[seasonId];
  if (!s) throw new Error(`Unknown season ${seasonId}; known: ${Object.keys(region.seasons).join(", ")}`);
  return {
    start: new Date(s.start + "Z"),
    end: s.end ? new Date(s.end + "Z") : new Date(),
  };
}
