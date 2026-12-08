// Run SNOWPACK a few days ahead from the end of the measured season run, driven by MeteoSwiss
// ICON-CH1 (1 km, about 33 h ahead) and ICON-CH2 (2 km, about 5 days) point forecasts from
// Open-Meteo, downscaled by Open-Meteo to each station's elevation.
//
// Each virtual slope restarts from its final .sno state (and .haz history, so new snow and
// drift sums carry on). New snow then comes from forecast precipitation instead of measured
// snow depth, so the forecast is a different and less constrained model run.
//
// Usage: node pipeline/forecast.ts [season]   (default: the current season)
// Needs "npm run model" for the season first.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ForecastInfo } from "../shared/data-format.ts";
import { loadRegion, ROOT } from "./lib/region.ts";
import { readSmetHeader } from "./lib/smet.ts";
import { iniFile, isoMinutes, runSnowpack, SLOPES } from "./lib/snowpack.ts";

const MODELS = ["meteoswiss_icon_ch1", "meteoswiss_icon_ch2"] as const;
const VARS = [
  "temperature_2m",
  "relative_humidity_2m",
  "precipitation",
  "wind_speed_10m",
  "wind_direction_10m",
  "shortwave_radiation",
] as const;
const MAX_LEAD_DAYS = 3; // days past the restart time; ICON-CH2 skill drops off beyond this
const MAX_CACHE_AGE_MS = 3600 * 1000; // ICON-CH1 updates every 3 h
const EXPERIMENT = "snowmap";


type Hourly = Record<string, (number | null)[]> & { time: string[] };

async function fetchForecast(code: string, lat: number, lon: number, alt: number): Promise<Hourly> {
  const dir = join(ROOT, "model", "raw", "forecast");
  mkdirSync(dir, { recursive: true });
  const cache = join(dir, `${code}.json`);
  if (existsSync(cache) && Date.now() - statSync(cache).mtimeMs < MAX_CACHE_AGE_MS) {
    return JSON.parse(readFileSync(cache, "utf8")).hourly;
  }
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    elevation: String(alt),
    hourly: VARS.join(","),
    models: MODELS.join(","),
    wind_speed_unit: "ms",
    past_days: "3",
    forecast_days: String(MAX_LEAD_DAYS + 2),
    timezone: "GMT",
  }).toString();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Open-Meteo ${res.status} for ${code}: ${await res.text()}`);
  const json = await res.json();
  writeFileSync(cache, JSON.stringify(json));
  return json.hourly;
}

async function icon1RunTime(): Promise<string | null> {
  try {
    const res = await fetch(`https://api.open-meteo.com/data/${MODELS[0]}/static/meta.json`);
    const meta = await res.json();
    return new Date(meta.last_run_initialisation_time * 1000).toISOString();
  } catch {
    return null;
  }
}

/** ICON-CH1 where it has data, ICON-CH2 after its horizon. */
function merged(h: Hourly, v: string, i: number): number | null {
  for (const m of MODELS) {
    const x = h[`${v}_${m}`]?.[i];
    if (x !== null && x !== undefined) return x;
  }
  return null;
}

function snoProfileDate(path: string): Date {
  const m = readFileSync(path, "utf8").match(/ProfileDate\s*=\s*(\S+)/);
  if (!m) throw new Error(`${path}: no ProfileDate`);
  return new Date(m[1].endsWith("Z") ? m[1] : `${m[1]}Z`);
}

async function main() {
  const region = loadRegion();
  const seasonId = process.argv[2] ?? Object.keys(region.seasons).find((s) => region.seasons[s].end === null);
  if (!seasonId) throw new Error("No open season in config/region.json to forecast");
  const measuredOut = join(ROOT, "model", "runs", seasonId, "output");
  if (!existsSync(measuredOut)) throw new Error(`No measured run for ${seasonId}; run "npm run model -- ${seasonId}" first`);

  const restart = new Date(
    Math.min(...region.stations.map((s) => snoProfileDate(join(measuredOut, `${s.code}_${EXPERIMENT}.sno`)).getTime())),
  );
  const runDir = join(ROOT, "model", "runs", `${seasonId}-forecast`);
  const inDir = join(runDir, "input");
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(inDir, { recursive: true });
  mkdirSync(join(runDir, "output"), { recursive: true });

  let end = new Date(restart.getTime() + MAX_LEAD_DAYS * 86400e3);
  for (const s of region.stations) {
    const h = readSmetHeader(join(ROOT, "model", "input", seasonId, `${s.code}.smet`));
    const hourly = await fetchForecast(s.code, h.latitude, h.longitude, h.altitude);
    const lines: string[] = [];
    let last: Date | null = null;
    hourly.time.forEach((ts, i) => {
      const t = new Date(`${ts}Z`);
      // One hour before the restart so SNOWPACK can interpolate to it.
      if (t.getTime() < restart.getTime() - 3600e3) return;
      const v = VARS.map((name) => merged(hourly, name, i));
      if (v.some((x) => x === null)) return;
      const [ta, rh, psum, vw, dw, iswr] = v as number[];
      lines.push(
        [
          `${ts}:00`,
          (ta + 273.15).toFixed(2),
          (rh / 100).toFixed(3),
          vw.toFixed(2),
          dw.toFixed(0),
          iswr.toFixed(1),
          psum.toFixed(2),
        ].join(" "),
      );
      last = t;
    });
    if (!last || lines.length < 24) throw new Error(`${s.code}: forecast does not reach past ${restart.toISOString()}`);
    end = new Date(Math.min(end.getTime(), (last as Date).getTime()));
    writeFileSync(
      join(inDir, `${s.code}.smet`),
      [
        "SMET 1.1 ASCII",
        "[HEADER]",
        `station_id   = ${s.code}`,
        `station_name = ${h.station_name}`,
        `latitude     = ${h.latitude}`,
        `longitude    = ${h.longitude}`,
        `altitude     = ${h.altitude}`,
        "nodata       = -999",
        "tz           = 0",
        `source       = Open-Meteo ${MODELS.join(" + ")}`,
        "fields       = timestamp TA RH VW DW ISWR PSUM",
        "[DATA]",
        ...lines,
        "",
      ].join("\n"),
    );
    for (const sl of SLOPES) {
      const id = sl.sector === 0 ? s.code : `${s.code}${sl.sector}`;
      copyFileSync(join(measuredOut, `${id}_${EXPERIMENT}.sno`), join(inDir, `${id}.sno`));
      const haz = join(measuredOut, `${id}_${EXPERIMENT}.haz`);
      if (existsSync(haz)) copyFileSync(haz, join(inDir, `${id}.haz`));
    }
  }

  end = new Date(Math.floor(end.getTime() / 3600e3) * 3600e3);
  writeFileSync(join(runDir, "io.ini"), iniFile(region, "forecast"));
  console.log(`Forecast from ${isoMinutes(restart)} to ${isoMinutes(end)} UTC`);
  runSnowpack(runDir, end);

  const meta: ForecastInfo = {
    source: "MeteoSwiss ICON-CH1 and ICON-CH2 via Open-Meteo",
    initialised: await icon1RunTime(),
    restart: restart.toISOString(),
    end: end.toISOString(),
  };
  writeFileSync(join(runDir, "forecast.json"), JSON.stringify(meta, null, 2));
  console.log(`Done. Output in ${join(runDir, "output")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
