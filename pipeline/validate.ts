// Compare the model concern with SLF avalanche bulletins and search for better thresholds.
//
// For every day with a bulletin, each alpine virtual slope (N/E/S/W at stations at or above
// 2000 m) is compared with the bulletin's danger level at that station's elevation. The bulletin
// level applies in its "core zone": the aspects and elevations it names for an avalanche problem.
// Elsewhere it is counted one level lower, the usual reading of the Swiss bulletin. Model concern
// low / moderate / high is compared with bulletin low / moderate / considerable or higher.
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
  for (const fairClassLevel of [1, 2] as const)
    for (const poorClassLevel of [2, 3] as const)
      for (const pwlCcl of [0.2, 0.3, 0.4])
        for (const newSnowModerate of [20, 30, 40])
          for (const newSnowHigh of [40, 50, 70])
            for (const driftModerate of [0.25, 1, 3])
              for (const wetLwc of [3, 6]) {
                if (newSnowHigh <= newSnowModerate) continue;
                yield { ...THRESHOLDS, fairClassLevel, poorClassLevel, pwlCcl, newSnowModerate, newSnowHigh, driftModerate, wetLwc };
              }
}

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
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

## ${tuneSeason}: current thresholds

${days} days, ${current.n} slope comparisons.

- Exact agreement: ${pct(current.exact)}
- Weighted agreement (kappa): ${current.kappa.toFixed(2)}
- Average model minus SLF: ${current.bias >= 0 ? "+" : ""}${current.bias.toFixed(2)} classes

${confusionMd(current)}

### Avalanche problems on the same slopes

${problemMd(problemTable(tune, tuneCases, THRESHOLDS))}

## Best of ${tried} threshold combinations on ${tuneSeason}

Change: ${diff(best.th)}

- Exact agreement: ${pct(best.s.exact)}
- Weighted agreement (kappa): ${best.s.kappa.toFixed(2)}
- Average model minus SLF: ${best.s.bias >= 0 ? "+" : ""}${best.s.bias.toFixed(2)} classes

${confusionMd(best.s)}

${problemMd(problemTable(tune, tuneCases, best.th))}
${
  check && checkCases.length
    ? `
## Check on ${checkSeason} (not used for tuning)

${new Set(checkCases.map((c) => c.di)).size} days, ${checkCases.length} slope comparisons.

| Thresholds | Exact agreement | Weighted agreement | Model minus SLF |
|---|---:|---:|---:|
| Current | ${pct(score(check, checkCases, THRESHOLDS).exact)} | ${score(check, checkCases, THRESHOLDS).kappa.toFixed(2)} | ${score(check, checkCases, THRESHOLDS).bias.toFixed(2)} |
| Best on ${tuneSeason} | ${pct(score(check, checkCases, best.th).exact)} | ${score(check, checkCases, best.th).kappa.toFixed(2)} | ${score(check, checkCases, best.th).bias.toFixed(2)} |
`
    : ""
}
## Caveats

- One season of tuning, at one region. The check season is short so far.
- The bulletin covers the whole Davos region; the model represents five stations.
- Agreement with the bulletin is a sanity check, not proof the model is right on any one slope.
- Wind slab detection is weak. Station winds are channelled by the terrain around each station,
  so the transport direction, and with it which slopes are loaded, is only a rough guess.
`;
  mkdirSync(join(ROOT, "docs"), { recursive: true });
  writeFileSync(join(ROOT, "docs", "validation.md"), md);
  console.log(md);
  console.log("Best thresholds:", JSON.stringify(best.th));
}

main();
