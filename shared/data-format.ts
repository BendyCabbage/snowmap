// Format of the static files the pipeline writes to web/public/data/<region>/ and the viewer reads.
// Types only, shared by pipeline/ and web/.

export const SECTORS = ["flat", "N", "E", "S", "W"] as const;
export type SectorIndex = 0 | 1 | 2 | 3 | 4;

export interface StationInfo {
  code: string;
  label: string;
  elevation: number;
  e: number; // LV95 easting
  n: number; // LV95 northing
}

export interface SeasonInfo {
  id: string;
  firstDate: string; // YYYY-MM-DD
  lastDate: string;
}

/** terrain.json */
export interface TerrainMeta {
  regionId: string;
  regionName: string;
  crs: "EPSG:2056";
  minE: number;
  minN: number;
  maxE: number;
  maxN: number;
  resolution: number;
  width: number;
  height: number;
  minElevation: number;
  maxElevation: number;
  /** Cells flatter than this use the flat-field profile. */
  flatBelowDeg: number;
  stations: StationInfo[]; // sorted by elevation, lowest first
  seasons: SeasonInfo[]; // newest first
  attribution: { text: string; url: string }[];
  /** When the pipeline wrote this data, ISO. */
  generated: string;
  /** True while a season is open and the data is meant to be refreshed daily. */
  live: boolean;
}

/**
 * cells.bin: CELL_PLANES planes of width*height Uint8, row-major, north row first.
 *   0 slope angle in whole degrees
 *   1 aspect sector (SectorIndex)
 *   2 index of the nearest station (into TerrainMeta.stations), by elevation difference plus a
 *     horizontal distance penalty; its profile is used for stability
 *   3 index of the second-nearest station
 *   4 interpolation weight towards the second station, 0..127
 * dem.f32: Float32 elevations in metres, same layout.
 */
export const CELL_PLANES = 5;

export interface ProfileRef {
  id: string; // e.g. "WFJ2-N"
  station: string;
  sector: SectorIndex;
}

/** Danger ratings and avalanche problems from one SLF bulletin, for the configured regions. */
export interface BulletinSummary {
  published: string; // ISO
  validFrom: string;
  validTo: string;
  unscheduled: boolean;
  regions: string[];
  ratings: {
    level: number; // 1 low .. 5 very high
    subdivision: string | null; // "minus" | "neutral" | "plus"
    period: string; // "all_day" | "earlier" | "later"
    lower: number | null; // m, rating applies above this
    upper: number | null; // m, rating applies below this
  }[];
  problems: {
    type: string; // CAAML: new_snow, wind_slab, persistent_weak_layers, wet_snow, gliding_snow, no_distinct_avalanche_problem
    period: string;
    lower: number | null;
    upper: number | null;
    aspects: string[]; // N, NE, E, SE, S, SW, W, NW
  }[];
}

/** Where the forecast days in a season index come from. */
export interface ForecastInfo {
  source: string;
  initialised: string | null; // weather model run time, ISO
  restart: string; // end of the measured run the forecast continues, ISO
  end: string;
}

/** <season>/index.json */
export interface SeasonIndex {
  season: string;
  dates: string[]; // YYYY-MM-DD
  times: string[]; // ISO UTC time of the profile used for each date
  profiles: ProfileRef[];
  /** [profile][date] snow depth in cm */
  hs: number[][];
  /** [profile][date] concern level 0..3 */
  concern: number[][];
  /** [profile][date] continuous concern score 1.0..3.0 (rounds to the level), 0 for no data */
  score: number[][];
  /** [station][date] new snow in 24 h / 72 h at the flat field, cm */
  hn24: Record<string, number[]>;
  hn72: Record<string, number[]>;
  /** [date] SLF bulletin valid at midday that date, or null if none was found */
  bulletins?: (BulletinSummary | null)[];
  /** Dates from this index on are SNOWPACK driven by a weather forecast, not by measurements. */
  forecastFrom?: number;
  forecast?: ForecastInfo;
}

export interface WeakLayerOut {
  depth: number;
  grain: string;
  pUnstable: number; // SLF instability model, 0..1
  sk38: number;
  ccl: number | null;
  persistent: boolean;
}

/** Layers as parallel arrays, ground first. */
export interface LayersOut {
  top: number[]; // cm above ground
  rho: number[]; // kg/m3
  T: number[]; // °C
  lwc: number[]; // % vol
  gt: number[]; // Swiss grain code
  gs: number[]; // mm
  hh: number[]; // hand hardness index 1..6
  sk38: number[];
  ccl: (number | null)[];
  p: (number | null)[]; // SLF instability model P_unstable, null where it does not apply
}

export interface ProfileOut {
  id: string;
  station: string;
  sector: SectorIndex;
  slopeAngle: number;
  hs: number;
  stabilityClass: number;
  surfaceHoarMm: number | null;
  level: number;
  score: number; // continuous concern 1.0..3.0, 0 for no data
  problems: string[];
  reasons: string[];
  weakLayer: WeakLayerOut | null;
  hn24: number;
  hn72: number;
  drift168: number; // SNOWPACK drift index at the station, max over 7 days, cm
  layers: LayersOut;
}

/** <season>/days/<date>.json */
export interface DayFile {
  date: string;
  time: string;
  profiles: Record<string, ProfileOut>;
}
