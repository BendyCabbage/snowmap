// Load one season of SNOWPACK output as daily snapshots per profile, together with the recent
// weather each concern assessment needs. Shared by build-web-data.ts and validate.ts.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { SECTORS, type ProfileRef, type SectorIndex, type StationInfo } from "../../shared/data-format.ts";
import { concatMet, MET, maxOver, readMet, rowAt, type MetSeries } from "./met.ts";
import { readPro, toSnapshot, type ProfileSnapshot } from "./pro.ts";
import { instability } from "./instability.ts";
import { loadRegion, ROOT } from "./region.ts";
import type { ProblemContext } from "./concern.ts";

export const PROFILE_HOUR_UTC = 6; // 07:00 CET: overnight conditions, as at the morning bulletin
const EXPERIMENT = "snowmap";

export function profileId(station: string, sector: number) {
  return `${station}-${SECTORS[sector]}`;
}

function fileId(station: string, sector: number) {
  return sector === 0 ? station : `${station}${sector}`;
}

const isoDate = (t: Date) => t.toISOString().slice(0, 10);

const SECTOR_AZIMUTH = [0, 0, 90, 180, 270];
const TRANSPORT_MIN_WIND = 4; // m/s; below this little snow moves

function angleDiff(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Direction the snow-transporting wind came from over the last `hours`, as a vector mean of wind
 * direction weighted by (speed - 4 m/s)^3, roughly how transport scales with speed.
 * Null when the wind was too light to move snow.
 */
function transportDirection(m: MetSeries, t: Date, hours: number): number | null {
  const vw = m.col(MET.vw);
  const dw = m.col(MET.dw);
  const end = rowAt(m, t);
  const start = rowAt(m, new Date(t.getTime() - hours * 3600e3));
  let x = 0;
  let y = 0;
  for (let i = Math.max(start + 1, 0); i <= end; i++) {
    const excess = vw[i] - TRANSPORT_MIN_WIND;
    if (!(excess > 0) || !Number.isFinite(dw[i])) continue;
    const w = excess ** 3;
    x += w * Math.sin((dw[i] * Math.PI) / 180);
    y += w * Math.cos((dw[i] * Math.PI) / 180);
  }
  if (x === 0 && y === 0) return null;
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

export interface SeasonData {
  seasonId: string;
  dates: string[];
  times: Date[];
  /** Index of the first date that comes from the forecast run, or null if there is none. */
  forecastFrom: number | null;
  profiles: ProfileRef[];
  /** [profile][date] */
  snaps: ProfileSnapshot[][];
  ctx: ProblemContext[][];
}

export function seasonOutputExists(seasonId: string): boolean {
  return existsSync(join(ROOT, "model", "runs", seasonId, "output"));
}

export function forecastRunDir(seasonId: string): string {
  return join(ROOT, "model", "runs", `${seasonId}-forecast`);
}

/**
 * Daily snapshots for one season. With `withForecast`, days after the last measured one are
 * added from the forecast run (pipeline/forecast.ts) when it continues this season's run;
 * their recent-weather lookbacks span the measured and forecast series.
 */
export function loadSeasonData(seasonId: string, stations: StationInfo[], withForecast = false): SeasonData {
  const runOut = join(ROOT, "model", "runs", seasonId, "output");
  const fcOut = join(forecastRunDir(seasonId), "output");
  const useForecast = withForecast && existsSync(join(forecastRunDir(seasonId), "forecast.json"));
  const profiles: ProfileRef[] = [];
  for (const s of stations)
    for (let k = 0; k < SECTORS.length; k++) profiles.push({ id: profileId(s.code, k), station: s.code, sector: k as SectorIndex });

  // Keep the daily snapshot time, plus the very last record of an unfinished season.
  const byProfile = new Map<string, Map<string, ProfileSnapshot>>();
  const mets = new Map<string, MetSeries>();
  const dateTime = new Map<string, Date>();
  let lastMeasuredDate = "";
  const daily = (recs: ReturnType<typeof readPro>, byDate: Map<string, ProfileSnapshot>, after: string) => {
    for (const r of recs) {
      const d = isoDate(r.time);
      if (d > after && r.time.getUTCHours() === PROFILE_HOUR_UTC && r.time.getUTCMinutes() === 0) byDate.set(d, toSnapshot(r));
    }
    const last = recs[recs.length - 1];
    if (last && isoDate(last.time) > after && !byDate.has(isoDate(last.time))) byDate.set(isoDate(last.time), toSnapshot(last));
  };
  for (const p of profiles) {
    const file = `${fileId(p.station, p.sector)}_${EXPERIMENT}`;
    const recs = readPro(join(runOut, `${file}.pro`));
    const byDate = new Map<string, ProfileSnapshot>();
    daily(recs, byDate, "");
    let met = readMet(join(runOut, `${file}.met`));
    if (useForecast && recs.length) {
      // Measured days keep their measured snapshot (the last one may be before 06:00);
      // forecast days are the ones after the last measured date.
      const measuredEnd = isoDate(recs[recs.length - 1].time);
      lastMeasuredDate = lastMeasuredDate && lastMeasuredDate < measuredEnd ? lastMeasuredDate : measuredEnd;
      daily(readPro(join(fcOut, `${file}.pro`)), byDate, measuredEnd);
      met = concatMet(met, readMet(join(fcOut, `${file}.met`)));
    }
    byProfile.set(p.id, byDate);
    mets.set(p.id, met);
    for (const [d, sn] of byDate) {
      if (!dateTime.has(d) || dateTime.get(d)!.getTime() > sn.time.getTime()) dateTime.set(d, sn.time);
    }
  }
  const dates = [...dateTime.keys()].sort().filter((d) => profiles.every((p) => byProfile.get(p.id)!.has(d)));
  const times = dates.map((d) => dateTime.get(d)!);
  const firstForecast = useForecast ? dates.findIndex((d) => d > lastMeasuredDate) : -1;

  const slopeAngle = loadRegion().virtual_slope_angle_deg;
  const snaps: ProfileSnapshot[][] = [];
  const ctx: ProblemContext[][] = [];
  for (const p of profiles) {
    const met = mets.get(p.id)!;
    const flat = mets.get(profileId(p.station, 0))!;
    const byDate = byProfile.get(p.id)!;
    const daySnaps = dates.map((d) => byDate.get(d)!);
    for (const sn of daySnaps) sn.pUnstable = instability(sn.layers, p.sector === 0 ? 0 : slopeAngle);
    snaps.push(daySnaps);
    ctx.push(
      times.map((time) => {
        const r = rowAt(flat, time);
        const hn24 = r < 0 ? 0 : flat.col(MET.hn24)[r] || 0;
        const hn72 = r < 0 ? 0 : flat.col(MET.hn72)[r] || 0;
        const transportDir = transportDirection(flat, time, 168);
        return {
          hn24,
          hn72,
          maxLwc24: Math.max(0, maxOver(met, MET.lwc, time, 24)),
          isSlope: p.sector !== 0,
          drift72: Math.max(0, maxOver(flat, MET.drift24, time, 72)),
          drift168: Math.max(0, maxOver(flat, MET.drift24, time, 168)),
          transportDir,
          isWindward: p.sector !== 0 && transportDir !== null && angleDiff(SECTOR_AZIMUTH[p.sector], transportDir) <= 45,
        };
      }),
    );
  }
  return { seasonId, dates, times, forecastFrom: firstForecast < 0 ? null : firstForecast, profiles, snaps, ctx };
}
