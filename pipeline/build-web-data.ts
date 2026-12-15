// Combine SNOWPACK output and terrain into the static files the viewer loads.
//
// Each grid cell is matched to a simulated profile by station (the two nearest by elevation plus a
// horizontal distance penalty) and aspect (flat field, or the N/E/S/W virtual slope).
// This is the "virtual slopes" approach SLF uses operationally: it captures elevation and aspect, but not terrain shading, wind
// channelling or anything else specific to a single slope.
//
// Usage: node pipeline/build-web-data.ts

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegion, ROOT } from "./lib/region.ts";
import { readSmetHeader } from "./lib/smet.ts";
import { wgs84ToLv95 } from "./lib/swisscoords.ts";
import { assessConcern } from "./lib/concern.ts";
import { forecastRunDir, loadSeasonData, seasonOutputExists } from "./lib/season-data.ts";
import { bulletinFor, readBulletins } from "./lib/bulletins.ts";
import {
  CELL_PLANES,
  type DayFile,
  type ProfileOut,
  type SeasonIndex,
  type StationInfo,
  type TerrainMeta,
} from "../shared/data-format.ts";

const FLAT_BELOW_DEG = 10;

const round = (v: number, d = 1) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : 0);

/** Horn's method slope (degrees) and aspect sector for each cell. */
function slopeAndSector(dem: Float32Array, w: number, h: number, res: number): { slope: Uint8Array; sector: Uint8Array } {
  const slope = new Uint8Array(w * h);
  const sector = new Uint8Array(w * h);
  const z = (x: number, y: number) => {
    const xc = Math.min(w - 1, Math.max(0, x));
    const yc = Math.min(h - 1, Math.max(0, y));
    return dem[yc * w + xc];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // y grows southwards, so "north" neighbours are y - 1.
      const a = z(x - 1, y - 1), b = z(x, y - 1), c = z(x + 1, y - 1);
      const d = z(x - 1, y), f = z(x + 1, y);
      const g = z(x - 1, y + 1), hh = z(x, y + 1), i = z(x + 1, y + 1);
      const dzdx = (c + 2 * f + i - (a + 2 * d + g)) / (8 * res); // towards east
      const dzdy = (a + 2 * b + c - (g + 2 * hh + i)) / (8 * res); // towards north
      const s = (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
      const idx = y * w + x;
      slope[idx] = Number.isFinite(s) ? Math.min(90, Math.round(s)) : 0;
      if (!(s >= FLAT_BELOW_DEG)) {
        sector[idx] = 0;
        continue;
      }
      // Aspect: direction the slope faces (downhill), clockwise from north.
      const aspect = ((Math.atan2(-dzdx, -dzdy) * 180) / Math.PI + 360) % 360;
      sector[idx] = 1 + (Math.floor((aspect + 45) / 90) % 4); // 1 N, 2 E, 3 S, 4 W
    }
  }
  return { slope, sector };
}

function main() {
  const region = loadRegion();
  const terrainDir = join(ROOT, "model", "terrain", region.id);
  const outDir = join(ROOT, "web", "public", "data", region.id);
  if (!existsSync(join(terrainDir, "dem.f32"))) throw new Error('No terrain; run "npm run fetch:terrain" first');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // ---- Stations (sorted by elevation) ----
  const anySeason = Object.keys(region.seasons)[0];
  const stations: StationInfo[] = region.stations
    .map(({ code }) => {
      const h = readSmetHeader(join(ROOT, "model", "input", anySeason, `${code}.smet`));
      const { e, n } = wgs84ToLv95(h.latitude, h.longitude);
      return { code, label: h.station_name, elevation: h.altitude, e: Math.round(e), n: Math.round(n) };
    })
    .sort((a, b) => a.elevation - b.elevation);

  // ---- Terrain and cell -> profile mapping ----
  const demMeta = JSON.parse(readFileSync(join(terrainDir, "dem.json"), "utf8"));
  const { width, height, resolution } = demMeta;
  const demBuf = readFileSync(join(terrainDir, "dem.f32"));
  const dem = new Float32Array(demBuf.buffer, demBuf.byteOffset, width * height);
  const { slope, sector } = slopeAndSector(dem, width, height, resolution);

  // Each cell uses the two stations that are "closest" by elevation difference plus a horizontal
  // distance penalty, so a nearby station is preferred over a distant one at the same height.
  const penaltyPerM = (region.station_distance_penalty_m_per_km ?? 50) / 1000;
  const cells = new Uint8Array(CELL_PLANES * width * height);
  const N = width * height;
  for (let i = 0; i < N; i++) {
    const z = dem[i];
    const ce = demMeta.minE + ((i % width) + 0.5) * resolution;
    const cn = demMeta.maxN - (Math.floor(i / width) + 0.5) * resolution;
    let a = 0, da = Infinity, b = 0, db = Infinity;
    for (let s = 0; s < stations.length; s++) {
      const st = stations[s];
      const d = Math.abs(z - st.elevation) + penaltyPerM * Math.hypot(ce - st.e, cn - st.n);
      if (d < da) {
        b = a; db = da; a = s; da = d;
      } else if (d < db) {
        b = s; db = d;
      }
    }
    // Inverse-distance weight towards the second station; at most 0.5 since da <= db.
    const wgt = da + db > 0 ? da / (da + db) : 0;
    cells[i] = slope[i];
    cells[N + i] = sector[i];
    cells[2 * N + i] = a;
    cells[3 * N + i] = b;
    cells[4 * N + i] = Math.floor(wgt * 255);
  }
  writeFileSync(join(outDir, "cells.bin"), cells);
  copyFileSync(join(terrainDir, "dem.f32"), join(outDir, "dem.f32"));
  copyFileSync(join(terrainDir, "imagery.jpg"), join(outDir, "imagery.jpg"));

  // ---- Seasons ----
  const seasonInfos: TerrainMeta["seasons"] = [];
  for (const seasonId of Object.keys(region.seasons)) {
    if (!seasonOutputExists(seasonId)) {
      console.warn(`Skipping ${seasonId}: no model output (run "npm run model -- ${seasonId}")`);
      continue;
    }
    const sd = loadSeasonData(seasonId, stations, true);
    const { dates, times, profiles } = sd;
    const bulletins = readBulletins(seasonId);
    if (bulletins.length === 0) console.warn(`  ${seasonId}: no bulletins (run "npm run fetch:bulletins -- ${seasonId}")`);

    const index: SeasonIndex = {
      season: seasonId,
      dates,
      times: times.map((t) => t.toISOString()),
      profiles,
      hs: profiles.map(() => []),
      concern: profiles.map(() => []),
      score: profiles.map(() => []),
      hn24: Object.fromEntries(stations.map((s) => [s.code, []])),
      hn72: Object.fromEntries(stations.map((s) => [s.code, []])),
      bulletins: dates.map((d) => bulletinFor(bulletins, d)),
    };
    if (sd.forecastFrom !== null) {
      index.forecastFrom = sd.forecastFrom;
      index.forecast = JSON.parse(readFileSync(join(forecastRunDir(seasonId), "forecast.json"), "utf8"));
    }

    const daysDir = join(outDir, seasonId, "days");
    rmSync(daysDir, { recursive: true, force: true }); // drop forecast days a newer run replaced
    mkdirSync(daysDir, { recursive: true });
    for (const [di, date] of dates.entries()) {
      const day: DayFile = { date, time: times[di].toISOString(), profiles: {} };
      for (const [pi, p] of profiles.entries()) {
        const snap = sd.snaps[pi][di];
        const ctx = sd.ctx[pi][di];
        const c = assessConcern(snap, ctx);
        const L = snap.layers;
        const out: ProfileOut = {
          id: p.id,
          station: p.station,
          sector: p.sector,
          slopeAngle: p.sector === 0 ? 0 : region.virtual_slope_angle_deg,
          hs: round(snap.hs),
          stabilityClass: snap.stabilityClass,
          surfaceHoarMm: snap.surfaceHoarMm === null ? null : round(snap.surfaceHoarMm),
          level: c.level,
          score: c.score,
          problems: c.problems,
          reasons: c.reasons,
          weakLayer: c.weakLayer && {
            ...c.weakLayer,
            depth: round(c.weakLayer.depth),
            pUnstable: round(c.weakLayer.pUnstable, 2),
            sk38: round(c.weakLayer.sk38, 2),
            ccl: c.weakLayer.ccl === null ? null : round(c.weakLayer.ccl, 2),
          },
          hn24: round(ctx.hn24),
          hn72: round(ctx.hn72),
          drift168: Math.round(ctx.drift168 * 10) / 10,
          layers: {
            top: L.map((l) => round(l.top)),
            rho: L.map((l) => Math.round(l.rho)),
            T: L.map((l) => round(l.T)),
            lwc: L.map((l) => round(l.lwc)),
            gt: L.map((l) => l.gt),
            gs: L.map((l) => round(l.gs, 2)),
            hh: L.map((l) => round(l.hh)),
            sk38: L.map((l) => round(l.sk38, 2)),
            ccl: L.map((l) => (l.ccl === null ? null : round(l.ccl, 2))),
            p: snap.pUnstable.map((v) => (Number.isFinite(v) ? round(v, 2) : null)),
          },
        };
        day.profiles[p.id] = out;
        index.hs[pi][di] = out.hs;
        index.concern[pi][di] = out.level;
        index.score[pi][di] = out.score;
        if (p.sector === 0) {
          index.hn24[p.station][di] = out.hn24;
          index.hn72[p.station][di] = out.hn72;
        }
      }
      writeFileSync(join(daysDir, `${date}.json`), JSON.stringify(day));
    }
    writeFileSync(join(outDir, seasonId, "index.json"), JSON.stringify(index));
    seasonInfos.push({ id: seasonId, firstDate: dates[0], lastDate: dates[dates.length - 1] });
    const withBulletin = index.bulletins!.filter(Boolean).length;
    const fc = sd.forecastFrom === null ? "" : `, forecast from ${dates[sd.forecastFrom]}`;
    console.log(`${seasonId}: ${dates.length} days (${withBulletin} with a bulletin), ${profiles.length} profiles (${dates[0]} to ${dates[dates.length - 1]}${fc})`);
  }
  seasonInfos.sort((a, b) => (a.id < b.id ? 1 : -1));
  const meta: TerrainMeta = {
    regionId: region.id,
    regionName: region.name,
    crs: "EPSG:2056",
    minE: demMeta.minE,
    minN: demMeta.minN,
    maxE: demMeta.maxE,
    maxN: demMeta.maxN,
    resolution,
    width,
    height,
    minElevation: demMeta.minElevation,
    maxElevation: demMeta.maxElevation,
    flatBelowDeg: FLAT_BELOW_DEG,
    stations,
    seasons: seasonInfos,
    // SLF data is CC BY 4.0 and asks for a visible source reference linking to www.slf.ch.
    attribution: [
      {
        text: "Weather station data: WSL Institute for Snow and Avalanche Research SLF, IMIS network (CC BY 4.0)",
        url: "https://www.slf.ch",
      },
      {
        text: "Avalanche bulletins: WSL Institute for Snow and Avalanche Research SLF (CC BY 4.0), summarised",
        url: "https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/",
      },
      { text: "Snow model: SNOWPACK 3.7.0, WSL Institute for Snow and Avalanche Research SLF", url: "https://snowpack.slf.ch" },
      {
        text: "Layer instability: random forest model by Mayer et al. (2022), SLF (MIT licence)",
        url: "https://doi.org/10.5194/tc-16-4593-2022",
      },
      {
        text: "Terrain and imagery: Federal Office of Topography swisstopo (swissALTI3D, SWISSIMAGE)",
        url: "https://www.swisstopo.admin.ch",
      },
      { text: "Weather forecast: MeteoSwiss ICON-CH1 and ICON-CH2 via Open-Meteo (CC BY 4.0)", url: "https://open-meteo.com" },
    ],
    generated: new Date().toISOString(),
    live: Object.values(region.seasons).some((s) => s.end === null),
  };
  writeFileSync(join(outDir, "terrain.json"), JSON.stringify(meta, null, 2));
  writeFileSync(join(ROOT, "web", "public", "data", "regions.json"), JSON.stringify([{ id: region.id, name: region.name }]));
  console.log(`Wrote ${outDir}`);
}

main();
