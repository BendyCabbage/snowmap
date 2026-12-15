// Download IMIS station records from the SLF measurement data service and
// convert one season into SMET files that SNOWPACK can read.
//
// Usage: node pipeline/fetch-imis.ts [season]   (season defaults to the first in config/region.json)
//
// Data: WSL Institute for Snow and Avalanche Research SLF (https://www.slf.ch),
// IMIS measuring network, https://doi.org/10.16904/envidat.406

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegion, ROOT, seasonRange } from "./lib/region.ts";

const RAW = join(ROOT, "model", "raw");
const INPUT = join(ROOT, "model", "input");
const BASE = "https://measurement-data.slf.ch/imis";
const STATIONS_API = "https://measurement-api.slf.ch/public/api/imis/stations";

// Re-download a raw file when the cached copy is older than this.
const MAX_CACHE_AGE_MS = 6 * 3600 * 1000;

const KELVIN = 273.15;

interface StationMeta {
  code: string;
  label: string;
  lat: number;
  lon: number;
  elevation: number;
}

// The station files hold the whole record since the 1990s (about 50 MB each) and SLF regenerates
// them once a day by appending. With a cached copy, fetch only the new bytes: request from a little
// before the end of the cached file and check that the overlap still matches, else download it all.
const OVERLAP_BYTES = 64 * 1024;

async function download(url: string, dest: string): Promise<void> {
  if (existsSync(dest) && Date.now() - statSync(dest).mtimeMs < MAX_CACHE_AGE_MS) return;
  if (existsSync(dest) && (await appendNew(url, dest))) return;
  console.log(`  downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

/** Append what was added to `url` since `dest` was saved. False if a full download is needed. */
async function appendNew(url: string, dest: string): Promise<boolean> {
  const size = statSync(dest).size;
  const from = Math.max(0, size - OVERLAP_BYTES);
  const res = await fetch(url, { headers: { Range: `bytes=${from}-` } });
  if (res.status !== 206) {
    await res.body?.cancel();
    return false;
  }
  const body = Buffer.from(await res.arrayBuffer());
  const cachedTail = readFileSync(dest).subarray(from);
  if (body.length < cachedTail.length || !body.subarray(0, cachedTail.length).equals(cachedTail)) return false;
  const added = body.subarray(cachedTail.length);
  if (added.length) appendFileSync(dest, added);
  const now = new Date();
  utimesSync(dest, now, now);
  console.log(`  ${url}: ${(added.length / 1024).toFixed(0)} KB new`);
  return true;
}

// IMIS column -> [SMET field, converter]
const COLUMNS: Record<string, [string, (v: number) => number]> = {
  TA_30MIN_MEAN: ["TA", (v) => v + KELVIN],
  RH_30MIN_MEAN: ["RH", (v) => v / 100],
  VW_30MIN_MEAN: ["VW", (v) => v],
  VW_30MIN_MAX: ["VW_MAX", (v) => v],
  DW_30MIN_MEAN: ["DW", (v) => v],
  RSWR_30MIN_MEAN: ["RSWR", (v) => v],
  TSS_30MIN_MEAN: ["TSS", (v) => v + KELVIN],
  TS0_30MIN_MEAN: ["TSG", (v) => v + KELVIN],
  HS: ["HS", (v) => v / 100],
  TS25_30MIN_MEAN: ["TS1", (v) => v + KELVIN],
  TS50_30MIN_MEAN: ["TS2", (v) => v + KELVIN],
  TS100_30MIN_MEAN: ["TS3", (v) => v + KELVIN],
};
const SMET_FIELDS = ["TA", "RH", "VW", "VW_MAX", "DW", "RSWR", "TSS", "TSG", "HS", "TS1", "TS2", "TS3"];

function convert(meta: StationMeta, csv: string, start: Date, end: Date): { smet: string; rows: number } {
  const lines = csv.split("\n");
  const header = lines[0].trim().split(",");
  const idx = (name: string) => header.indexOf(name);
  const iDate = idx("measure_date");
  const colIdx = Object.keys(COLUMNS).map((c) => [idx(c), COLUMNS[c]] as const);

  const out: string[] = [];
  for (let li = 1; li < lines.length; li++) {
    const line = lines[li];
    if (!line) continue;
    const parts = line.split(",");
    const t = new Date(parts[iDate].replace(" ", "T"));
    if (t < start || t > end) continue;
    const values: Record<string, number> = {};
    for (const [ci, [field, fn]] of colIdx) {
      if (ci < 0) continue;
      const raw = parts[ci];
      if (raw === undefined || raw === "") continue;
      const v = Number(raw);
      if (Number.isFinite(v)) values[field] = fn(v);
    }
    const ts = t.toISOString().slice(0, 16);
    out.push(
      ts + " " + SMET_FIELDS.map((f) => (f in values ? values[f].toFixed(3) : "-999")).join(" "),
    );
  }

  const header_ = [
    "SMET 1.1 ASCII",
    "[HEADER]",
    `station_id       = ${meta.code}`,
    `station_name     = ${meta.label}`,
    `latitude         = ${meta.lat.toFixed(6)}`,
    `longitude        = ${meta.lon.toFixed(6)}`,
    `altitude         = ${meta.elevation.toFixed(1)}`,
    "nodata           = -999",
    "tz               = 0",
    "source           = WSL Institute for Snow and Avalanche Research SLF, IMIS network (doi:10.16904/envidat.406)",
    `fields           = timestamp ${SMET_FIELDS.join(" ")}`,
    "[DATA]",
  ];
  return { smet: header_.concat(out).join("\n") + "\n", rows: out.length };
}

async function main() {
  const region = loadRegion();
  const seasonId = process.argv[2] ?? Object.keys(region.seasons)[0];
  const { start, end } = seasonRange(region, seasonId);
  // Include a few days before the season start so the model has data at its first step.
  const fetchStart = new Date(start.getTime() - 3 * 86400 * 1000);

  mkdirSync(RAW, { recursive: true });
  const seasonDir = join(INPUT, seasonId);
  mkdirSync(seasonDir, { recursive: true });

  const allStations: StationMeta[] = await (await fetch(STATIONS_API)).json();
  const metas = new Map(allStations.map((s) => [s.code, s]));

  for (const { code } of region.stations) {
    const meta = metas.get(code);
    if (!meta) throw new Error(`Station ${code} not found in the IMIS station list`);
    console.log(`${code} (${meta.label}, ${meta.elevation} m)`);
    const rawFile = join(RAW, `${code}.csv`);
    await download(`${BASE}/data/by_station/${code}.csv`, rawFile);
    const { smet, rows } = convert(meta, readFileSync(rawFile, "utf8"), fetchStart, end);
    if (rows === 0) throw new Error(`${code}: no data in ${seasonId}`);
    writeFileSync(join(seasonDir, `${code}.smet`), smet);
    console.log(`  wrote ${rows} rows for ${seasonId}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
