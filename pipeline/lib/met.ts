// Reader for SNOWPACK .met time series (legacy MET format). Rows start with "0203,<date>,...".
// Columns are looked up by their header name so a different SNOWPACK version does not
// silently shift them.

import { readFileSync } from "node:fs";

export interface MetSeries {
  time: Date[];
  col: (name: string) => Float64Array;
}

export const MET = {
  hs: "Modelled snow depth (vertical)",
  hn24: "Height of new snow HN (24h vertical)",
  hn72: "3d sum of daily height of new snow (vertical)",
  drift24: "24h Drift index (vertical)",
  lwc: "Liquid Water Content (of snowpack)",
  swe: "SWE (of snowpack)",
  tss: "Modeled surface temperature",
  ta: "Air temperature",
  vw: "Wind speed",
  dw: "Wind direction at snow station",
} as const;

export function readMet(path: string): MetSeries {
  const lines = readFileSync(path, "utf8").split("\n");
  const header = lines.find((l) => l.startsWith("ID,Date"));
  if (!header) throw new Error(`${path}: no column header`);
  const names = header.split(",");
  const rows = lines.filter((l) => l.startsWith("0203,")).map((l) => l.split(","));
  const time = rows.map((p) => {
    const [d, t] = p[1].split(" ");
    const [dd, mm, yyyy] = d.split(".");
    return new Date(`${yyyy}-${mm}-${dd}T${t}Z`);
  });
  const cache = new Map<string, Float64Array>();
  return {
    time,
    col(name: string) {
      let c = cache.get(name);
      if (!c) {
        const i = names.indexOf(name);
        if (i < 0) throw new Error(`${path}: no column "${name}"`);
        c = Float64Array.from(rows, (p) => {
          const v = Number(p[i]);
          return v <= -999 ? NaN : v;
        });
        cache.set(name, c);
      }
      return c;
    },
  };
}

/** Rows of `a`, then the rows of `b` that come after them (a forecast run continuing a measured one). */
export function concatMet(a: MetSeries, b: MetSeries): MetSeries {
  const lastA = a.time.length ? a.time[a.time.length - 1].getTime() : -Infinity;
  const from = b.time.findIndex((t) => t.getTime() > lastA);
  const skip = from < 0 ? b.time.length : from;
  const cache = new Map<string, Float64Array>();
  return {
    time: [...a.time, ...b.time.slice(skip)],
    col(name: string) {
      let c = cache.get(name);
      if (!c) {
        const ca = a.col(name);
        const cb = b.col(name).subarray(skip);
        c = new Float64Array(ca.length + cb.length);
        c.set(ca);
        c.set(cb, ca.length);
        cache.set(name, c);
      }
      return c;
    },
  };
}

/** Index of the last row at or before t (rows are hourly and sorted). */
export function rowAt(m: MetSeries, t: Date): number {
  const target = t.getTime();
  let lo = 0;
  let hi = m.time.length - 1;
  if (hi < 0 || m.time[0].getTime() > target) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (m.time[mid].getTime() <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Maximum of a column over the window (t - hours, t]. */
export function maxOver(m: MetSeries, name: string, t: Date, hours: number): number {
  const c = m.col(name);
  const end = rowAt(m, t);
  const start = rowAt(m, new Date(t.getTime() - hours * 3600e3));
  let best = -Infinity;
  for (let i = Math.max(start + 1, 0); i <= end; i++) if (c[i] > best) best = c[i];
  return best;
}
