// Compare the model concern with SLF avalanche bulletins and search for better thresholds.
//
// For every day with a bulletin, each alpine virtual slope (N/E/S/W at stations at or above
// 2000 m) is compared with the bulletin's danger level at that station's elevation. The bulletin
// level applies in its "core zone": the aspects and elevations it names for an avalanche problem.
// Elsewhere it is counted one level lower, the usual reading of the Swiss bulletin. Model concern
// low / moderate / high is compared with bulletin low / moderate / considerable or higher, and
// the continuous score's rank correlation with the bulletin says whether its decimals carry
// information beyond the level.
//
// This checks whether the model's summary tracks the forecasters' assessment. It does not make
// the model a forecast.
//
// Usage: node pipeline/validate.ts [tuneSeason] [checkSeason]
// Writes docs/validation.md.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SECTORS, type StationInfo } from "../shared/data-format.ts";
import { assessConcern, THRESHOLDS, type Thresholds } from "./lib/concern.ts";
import { bulletinFor, dangerAt, problemsAt, readBulletins } from "./lib/bulletins.ts";
import { loadRegion, ROOT } from "./lib/region.ts";
import { loadSeasonData, type SeasonData } from "./lib/season-data.ts";

const MIN_STATION_ELEVATION = 2000;

const PROBLEM_MAP: Record<string, string> = {
  "persistent weak layer": "persistent_weak_layers",
  "new snow": "new_snow",
  "wind slab": "wind_slab",
  "wet snow": "wet_snow",
};
const PROBLEM_NAMES: Record<string, string> = {
  persistent_weak_layers: "Persistent weak layer",
  new_snow: "New snow",
  wind_slab: "Wind slab",
  wet_snow: "Wet snow",
};

interface Case {
  pi: number; // profile index
  di: number; // date index
  target: number; // 1..3
  bulletinProblems: string[];
}

function buildCases(sd: SeasonData, stations: StationInfo[], seasonId: string): Case[] {
  const bulletins = readBulletins(seasonId);
  const elev = new Map(stations.map((s) => [s.code, s.elevation]));
  const cases: Case[] = [];
  sd.dates.forEach((date, di) => {
    const b = bulletinFor(bulletins, date);
    if (!b) return;
    sd.profiles.forEach((p, pi) => {
      const z = elev.get(p.station)!;
      if (p.sector === 0 || z < MIN_STATION_ELEVATION) return;
      const level = dangerAt(b, z);
      if (level === 0) return;
      const probs = problemsAt(b, z, SECTORS[p.sector]);
      const inCore = probs.length > 0;
      const effective = inCore ? level : Math.max(1, level - 1);
      cases.push({ pi, di, target: Math.min(3, effective), bulletinProblems: probs });
    });
  });
  return cases;
}

interface Score {
  n: number;
  exact: number;
  kappa: number;
  bias: number;
  confusion: number[][]; // [model-1][target-1]
}

function score(sd: SeasonData, cases: Case[], th: Thresholds): Score {
  const conf = [0, 1, 2].map(() => [0, 0, 0]);
  let exact = 0;
  let bias = 0;
  for (const c of cases) {
    const m = Math.max(1, assessConcern(sd.snaps[c.pi][c.di], sd.ctx[c.pi][c.di], th).level);
    conf[m - 1][c.target - 1]++;
    if (m === c.target) exact++;
    bias += m - c.target;
  }
  const n = cases.length;
  // Quadratic weighted kappa
  const rowSum = conf.map((r) => r.reduce((a, b) => a + b, 0));
  const colSum = [0, 1, 2].map((j) => conf.reduce((a, r) => a + r[j], 0));
  let obs = 0;
  let exp = 0;
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) {
      const w = ((i - j) / 2) ** 2;
      obs += w * conf[i][j];
      exp += (w * rowSum[i] * colSum[j]) / n;
    }
  return { n, exact: exact / n, kappa: exp > 0 ? 1 - obs / exp : 0, bias: bias / n, confusion: conf };
}

/** Spearman rank correlation, with tied values given their average rank. */
function spearman(a: number[], b: number[]): number {
  const rank = (v: number[]) => {
    const idx = v.map((_, i) => i).sort((i, j) => v[i] - v[j]);
    const r = new Array<number>(v.length);
    for (let s = 0; s < idx.length; ) {
      let e = s;
      while (e + 1 < idx.length && v[idx[e + 1]] === v[idx[s]]) e++;
      for (let k = s; k <= e; k++) r[idx[k]] = (s + e) / 2 + 1;
      s = e + 1;
    }
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const mean = (v: number[]) => v.reduce((x, y) => x + y, 0) / v.length;
  const ma = mean(ra);
  const mb = mean(rb);
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < ra.length; i++) {
    sab += (ra[i] - ma) * (rb[i] - mb);
    saa += (ra[i] - ma) ** 2;
    sbb += (rb[i] - mb) ** 2;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}

/** Rank correlation with the bulletin target, of the continuous score and of the level alone. */
function correlation(sd: SeasonData, cases: Case[], th: Thresholds) {
  const cs = cases.map((c) => assessConcern(sd.snaps[c.pi][c.di], sd.ctx[c.pi][c.di], th));
  const target = cases.map((c) => c.target);
  return {
    score: spearman(cs.map((c) => Math.max(1, c.score)), target),
    level: spearman(cs.map((c) => Math.max(1, c.level)), target),
  };
}

function problemTable(sd: SeasonData, cases: Case[], th: Thresholds) {
  const rows: Record<string, { hit: number; miss: number; fa: number; cn: number }> = {};
  for (const t of Object.values(PROBLEM_MAP)) rows[t] = { hit: 0, miss: 0, fa: 0, cn: 0 };
  for (const c of cases) {
    const model = new Set(assessConcern(sd.snaps[c.pi][c.di], sd.ctx[c.pi][c.di], th).problems.map((p) => PROBLEM_MAP[p]));
    for (const t of Object.keys(rows)) {
      const b = c.bulletinProblems.includes(t);
      const m = model.has(t);
      if (b && m) rows[t].hit++;
      else if (b) rows[t].miss++;
      else if (m) rows[t].fa++;
      else rows[t].cn++;
    }
  }
  return rows;
}

function* grid(): Generator<Thresholds> {
  for (const rfModerate of [0.4, 0.5, 0.6])
    for (const rfHigh of [0.7, 0.77, 0.85])
      for (const newSnowModerate of [20, 30, 40])
        for (const newSnowHigh of [40, 50, 70])
          for (const driftModerate of [0.25, 1, 3])
            for (const wetLwc of [3, 6]) {
              if (newSnowHigh <= newSnowModerate) continue;
              yield { ...THRESHOLDS, rfModerate, rfHigh, newSnowModerate, newSnowHigh, driftModerate, wetLwc };
            }
}

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
const corrMd = (c: { score: number; level: number }) =>
  `- Rank correlation with SLF (Spearman): score ${c.score.toFixed(2)}, level alone ${c.level.toFixed(2)}`;
const LEVEL_NAMES = ["low", "moderate", "high"];

function confusionMd(s: Score): string {
  const head = "| Model ↓ / SLF → | low | moderate | considerable+ |\n|---|---:|---:|---:|";
  const body = s.confusion.map((r, i) => `| ${LEVEL_NAMES[i]} | ${r.join(" | ")} |`).join("\n");
  return `${head}\n${body}`;
}

function problemMd(rows: ReturnType<typeof problemTable>): string {
  const lines = ["| Problem | SLF named it | Model caught it | Model flagged it, SLF didn't |", "|---|---:|---:|---:|"];
  for (const [t, r] of Object.entries(rows)) {
    const named = r.hit + r.miss;
    const flagged = r.hit + r.fa;
    lines.push(
      `| ${PROBLEM_NAMES[t]} | ${named} | ${named ? pct(r.hit / named) : "–"} | ${flagged ? pct(r.fa / flagged) : "–"} |`,
    );
  }
  return lines.join("\n");
}

function diff(th: Thresholds): string {
  const parts = (Object.keys(th) as (keyof Thresholds)[])
    .filter((k) => th[k] !== THRESHOLDS[k])
    .map((k) => `\`${k}\` ${THRESHOLDS[k]} → ${th[k]}`);
  return parts.length ? parts.join(", ") : "no change";
}

function main() {
  const region = loadRegion();
  const seasons = Object.keys(region.seasons);
  const tuneSeason = process.argv[2] ?? seasons.find((s) => region.seasons[s].end !== null) ?? seasons[0];
  const checkSeason = process.argv[3] ?? seasons.find((s) => s !== tuneSeason);

  const terrain = JSON.parse(readFileSync(join(ROOT, "web", "public", "data", region.id, "terrain.json"), "utf8"));
  const stations: StationInfo[] = terrain.stations;

  const tune = loadSeasonData(tuneSeason, stations);
  const tuneCases = buildCases(tune, stations, tuneSeason);
  if (tuneCases.length === 0) throw new Error(`No bulletins for ${tuneSeason}; run "npm run fetch:bulletins -- ${tuneSeason}"`);

  const current = score(tune, tuneCases, THRESHOLDS);
  const currentCorr = correlation(tune, tuneCases, THRESHOLDS);
  let best = { th: THRESHOLDS, s: current };
  let tried = 0;
  for (const th of grid()) {
    tried++;
    const s = score(tune, tuneCases, th);
    if (s.kappa > best.s.kappa + 1e-9) best = { th, s };
  }

  const check = checkSeason ? loadSeasonData(checkSeason, stations) : null;
  const checkCases = check && checkSeason ? buildCases(check, stations, checkSeason) : [];

  const days = new Set(tuneCases.map((c) => c.di)).size;
  const md = `# Model concern vs SLF avalanche bulletin

Generated by \`npm run validate\` on ${new Date().toISOString().slice(0, 10)}.

Each day with an SLF bulletin for Davos (CH-5123), every alpine virtual slope (N, E, S and W at
${stations.filter((s) => s.elevation >= MIN_STATION_ELEVATION).map((s) => `${s.code} ${s.elevation} m`).join(", ")}) is compared
with the bulletin's danger level at that station's elevation. The level counts in full where the
bulletin names an avalanche problem for that aspect and elevation, and one level lower elsewhere.
Model low / moderate / high is compared with bulletin low / moderate / considerable or higher.

"Weighted agreement" is quadratic weighted kappa: 0 is no better than chance, 1 is perfect, and
being two classes out counts four times as much as one.

"Rank correlation" compares the continuous concern score (1.0–3.0) with the same bulletin
classes. If the score's correlation is higher than the level's alone, its decimals put slopes in
a more bulletin-like order within each level, rather than adding noise.

## ${tuneSeason}: current thresholds

${days} days, ${current.n} slope comparisons.

- Exact agreement: ${pct(current.exact)}
- Weighted agreement (kappa): ${current.kappa.toFixed(2)}
- Average model minus SLF: ${current.bias >= 0 ? "+" : ""}${current.bias.toFixed(2)} classes
${corrMd(currentCorr)}

${confusionMd(current)}

### Avalanche problems on the same slopes

${problemMd(problemTable(tune, tuneCases, THRESHOLDS))}

## Best of ${tried} threshold combinations on ${tuneSeason}

Change: ${diff(best.th)}

- Exact agreement: ${pct(best.s.exact)}
- Weighted agreement (kappa): ${best.s.kappa.toFixed(2)}
- Average model minus SLF: ${best.s.bias >= 0 ? "+" : ""}${best.s.bias.toFixed(2)} classes
${corrMd(correlation(tune, tuneCases, best.th))}

${confusionMd(best.s)}

${problemMd(problemTable(tune, tuneCases, best.th))}
${
  check && checkCases.length
    ? `
## Check on ${checkSeason} (not used for tuning)

${new Set(checkCases.map((c) => c.di)).size} days, ${checkCases.length} slope comparisons.

| Thresholds | Exact agreement | Weighted agreement | Model minus SLF | Rank correlation, score | Rank correlation, level |
|---|---:|---:|---:|---:|---:|
${[["Current", THRESHOLDS] as const, [`Best on ${tuneSeason}`, best.th] as const]
  .map(([name, th]) => {
    const s = score(check, checkCases, th);
    const c = correlation(check, checkCases, th);
    return `| ${name} | ${pct(s.exact)} | ${s.kappa.toFixed(2)} | ${s.bias.toFixed(2)} | ${c.score.toFixed(2)} | ${c.level.toFixed(2)} |`;
  })
  .join("\n")}
`
    : ""
}
## Caveats

- One season of tuning, at one region. The check season is short so far.
- The bulletin covers the whole Davos region; the model represents five stations.
- Agreement with the bulletin is a sanity check, not proof the model is right on any one slope.
- Layer stability comes from SLF's random forest instability model (Mayer et al., 2022), which
  was trained on observed snow profiles from the Swiss Alps and SNOWPACK simulations at IMIS
  stations, and is applied here to our own runs unchanged.
- Wind slab detection is weak. Station winds are channelled by the terrain around each station,
  so the transport direction, and with it which slopes are loaded, is only a rough guess.
`;
  mkdirSync(join(ROOT, "docs"), { recursive: true });
  writeFileSync(join(ROOT, "docs", "validation.md"), md);
  console.log(md);
  console.log("Best thresholds:", JSON.stringify(best.th));
}

main();
