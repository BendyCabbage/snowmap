// Load one season of SNOWPACK output as daily snapshots per profile, together with the recent
// weather each concern assessment needs. Shared by build-web-data.ts and validate.ts.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { SECTORS, type ProfileRef, type SectorIndex, type StationInfo } from "../../shared/data-format.ts";
import { MET, maxOver, readMet, rowAt, type MetSeries } from "./met.ts";
import { readPro, toSnapshot, type ProfileSnapshot } from "./pro.ts";
import { ROOT } from "./region.ts";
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
  profiles: ProfileRef[];
  /** [profile][date] */
  snaps: ProfileSnapshot[][];
  ctx: ProblemContext[][];
}

export function seasonOutputExists(seasonId: string): boolean {
  return existsSync(join(ROOT, "model", "runs", seasonId, "output"));
}

export function loadSeasonData(seasonId: string, stations: StationInfo[]): SeasonData {
  const runOut = join(ROOT, "model", "runs", seasonId, "output");
  const profiles: ProfileRef[] = [];
  for (const s of stations)
    for (let k = 0; k < SECTORS.length; k++) profiles.push({ id: profileId(s.code, k), station: s.code, sector: k as SectorIndex });

  // Keep the daily snapshot time, plus the very last record of an unfinished season.
  const byProfile = new Map<string, Map<string, ProfileSnapshot>>();
  const mets = new Map<string, MetSeries>();
  const dateTime = new Map<string, Date>();
  for (const p of profiles) {
    const base = join(runOut, `${fileId(p.station, p.sector)}_${EXPERIMENT}`);
    const recs = readPro(`${base}.pro`);
    const byDate = new Map<string, ProfileSnapshot>();
    for (const r of recs) {
      if (r.time.getUTCHours() === PROFILE_HOUR_UTC && r.time.getUTCMinutes() === 0) byDate.set(isoDate(r.time), toSnapshot(r));
    }
    const last = recs[recs.length - 1];
    if (last && !byDate.has(isoDate(last.time))) byDate.set(isoDate(last.time), toSnapshot(last));
    byProfile.set(p.id, byDate);
    mets.set(p.id, readMet(`${base}.met`));
    for (const [d, sn] of byDate) {
      if (!dateTime.has(d) || dateTime.get(d)!.getTime() > sn.time.getTime()) dateTime.set(d, sn.time);
    }
  }
  const dates = [...dateTime.keys()].sort().filter((d) => profiles.every((p) => byProfile.get(p.id)!.has(d)));
  const times = dates.map((d) => dateTime.get(d)!);

  const snaps: ProfileSnapshot[][] = [];
  const ctx: ProblemContext[][] = [];
  for (const p of profiles) {
    const met = mets.get(p.id)!;
    const flat = mets.get(profileId(p.station, 0))!;
    const byDate = byProfile.get(p.id)!;
    snaps.push(dates.map((d) => byDate.get(d)!));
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
  return { seasonId, dates, times, profiles, snaps, ctx };
}
