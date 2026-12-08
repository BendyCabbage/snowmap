import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BulletinSummary } from "../../shared/data-format.ts";
import { ROOT } from "./region.ts";

export function readBulletins(seasonId: string): BulletinSummary[] {
  const p = join(ROOT, "model", "raw", "bulletins", `${seasonId}.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : [];
}

/** The bulletin covering midday (UTC) of the given date; the latest-published one if several do. */
export function bulletinFor(bulletins: BulletinSummary[], date: string): BulletinSummary | null {
  const noon = new Date(`${date}T12:00:00Z`).getTime();
  let best: BulletinSummary | null = null;
  for (const b of bulletins) {
    if (new Date(b.validFrom).getTime() <= noon && noon < new Date(b.validTo).getTime()) {
      if (!best || b.published > best.published) best = b;
    }
  }
  return best;
}

const inBand = (z: number, lower: number | null, upper: number | null) =>
  (lower === null || z >= lower) && (upper === null || z < upper);

/** Highest danger level that applies at an elevation, over the whole day. */
export function dangerAt(b: BulletinSummary, elevation: number): number {
  let level = 0;
  for (const r of b.ratings) if (inBand(elevation, r.lower, r.upper)) level = Math.max(level, r.level);
  return level;
}

/** Avalanche problems that the bulletin places at this elevation and aspect (N, E, S, W, ...). */
export function problemsAt(b: BulletinSummary, elevation: number, aspect: string): string[] {
  return b.problems
    .filter((p) => p.type !== "no_distinct_avalanche_problem")
    .filter((p) => inBand(elevation, p.lower, p.upper) && (p.aspects.length === 0 || p.aspects.includes(aspect)))
    .map((p) => p.type);
}
