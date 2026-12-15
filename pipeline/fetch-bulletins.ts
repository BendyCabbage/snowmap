// Download SLF avalanche bulletins for one season and keep, for the configured warning regions,
// only the danger ratings and avalanche problems. Used to compare the model with the bulletin and
// to show the day's official rating next to the map.
//
// Usage: node pipeline/fetch-bulletins.ts [season]
//
// Source: WSL Institute for Snow and Avalanche Research SLF, avalanche bulletin (CAAML v6 via
// https://aws.slf.ch/api/bulletin-list/caaml). SLF data service terms of use apply.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegion, ROOT, seasonRange } from "./lib/region.ts";
import type { BulletinSummary } from "../shared/data-format.ts";

const LIST = "https://aws.slf.ch/api/bulletin-list/caaml/en/json";
const PAGE = 5; // each entry is a whole Swiss bulletin, about 2 MB; keep requests small

interface CaamlBulletin {
  publicationTime: string;
  validTime: { startTime: string; endTime: string };
  unscheduled?: boolean;
  regions: { regionID: string; name: string }[];
  dangerRatings?: {
    mainValue: string;
    validTimePeriod?: string;
    elevation?: { lowerBound?: string; upperBound?: string };
    customData?: { CH?: { subdivision?: string } };
  }[];
  avalancheProblems?: {
    problemType: string;
    validTimePeriod?: string;
    elevation?: { lowerBound?: string; upperBound?: string };
    aspects?: string[];
  }[];
}

const LEVELS: Record<string, number> = { low: 1, moderate: 2, considerable: 3, high: 4, very_high: 5 };

function bound(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v);
  // SLF uses metres; "treeline" appears in some services. Treat it as 2000 m around Davos.
  return Number.isFinite(n) ? n : v === "treeline" ? 2000 : null;
}

function summarise(b: CaamlBulletin, regionIds: string[]): BulletinSummary {
  return {
    published: b.publicationTime,
    validFrom: b.validTime.startTime,
    validTo: b.validTime.endTime,
    unscheduled: !!b.unscheduled,
    regions: b.regions.filter((r) => regionIds.includes(r.regionID)).map((r) => r.name),
    ratings: (b.dangerRatings ?? [])
      .filter((r) => r.mainValue in LEVELS)
      .map((r) => ({
        level: LEVELS[r.mainValue],
        subdivision: r.customData?.CH?.subdivision ?? null,
        period: r.validTimePeriod ?? "all_day",
        lower: bound(r.elevation?.lowerBound),
        upper: bound(r.elevation?.upperBound),
      })),
    problems: (b.avalancheProblems ?? []).map((p) => ({
      type: p.problemType,
      period: p.validTimePeriod ?? "all_day",
      lower: bound(p.elevation?.lowerBound),
      upper: bound(p.elevation?.upperBound),
      aspects: p.aspects ?? [],
    })),
  };
}

/** GET with a few retries: the SLF API occasionally answers 502/503 for a moment. */
async function fetchJson<T>(url: string): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 5000 * attempt));
    try {
      const res = await fetch(url);
      if (res.ok) return (await res.json()) as T;
      last = new Error(`${url}: HTTP ${res.status}`);
      if (res.status < 500) break; // a client error will not fix itself
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

async function main() {
  const region = loadRegion();
  const seasonId = process.argv[2] ?? Object.keys(region.seasons)[0];
  const { start, end } = seasonRange(region, seasonId);
  const regionIds = region.bulletin_regions ?? [];
  if (regionIds.length === 0) throw new Error("Set bulletin_regions in config/region.json (e.g. CH-5123 for Davos)");

  const dir = join(ROOT, "model", "raw", "bulletins");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${seasonId}.json`);
  const closed = region.seasons[seasonId].end !== null;
  if (closed && existsSync(out)) {
    console.log(`${seasonId}: using cached ${out}`);
    return;
  }

  // For an open season, only fetch what was published since the last run.
  const cached: BulletinSummary[] = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : [];
  const newestCached = cached.reduce((t, b) => Math.max(t, new Date(b.published).getTime()), -Infinity);
  const found: BulletinSummary[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const url = `${LIST}?limit=${PAGE}&offset=${offset}`;
    let page: { bulletins: CaamlBulletin[] }[];
    try {
      page = await fetchJson(url);
    } catch (err) {
      // Keep the bulletins from the last successful fetch rather than stopping the daily update;
      // the viewer then shows "not out yet" for the newest days.
      if (existsSync(out)) {
        console.warn(`Could not fetch bulletins (${(err as Error).message}); keeping ${out}`);
        return;
      }
      throw err;
    }
    if (page.length === 0) break;
    let oldest = Infinity;
    for (const collection of page) {
      for (const b of collection.bulletins) {
        const t = new Date(b.validTime.endTime).getTime();
        oldest = Math.min(oldest, new Date(b.publicationTime).getTime());
        if (t < start.getTime() || new Date(b.validTime.startTime) > end) continue;
        if (b.regions.some((r) => regionIds.includes(r.regionID))) found.push(summarise(b, regionIds));
      }
    }
    console.log(`  offset ${offset}: back to ${new Date(oldest).toISOString().slice(0, 10)}, ${found.length} bulletins kept`);
    if (oldest < start.getTime() || oldest <= newestCached) break;
  }
  // Merge with the cache; a bulletin is identified by its publication and validity times.
  const key = (b: BulletinSummary) => `${b.published}|${b.validFrom}`;
  const merged = new Map(cached.map((b) => [key(b), b]));
  for (const b of found) merged.set(key(b), b);
  found.splice(0, found.length, ...merged.values());
  found.sort((a, b) => a.published.localeCompare(b.published));
  writeFileSync(out, JSON.stringify(found));
  console.log(`${seasonId}: ${found.length} bulletins for ${regionIds.join(", ")} -> ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
