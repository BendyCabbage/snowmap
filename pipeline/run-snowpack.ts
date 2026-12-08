// Run SNOWPACK on each station for one season, with SLF's operational "virtual slopes" layout:
// the flat study plot plus four 38° slopes facing N, E, S and W. Wind-driven snow is
// redistributed from the windward to the lee slope by SNOWPACK itself (SNOW_REDISTRIBUTION).
// Configuration: pipeline/lib/snowpack.ts.
//
// Usage: node pipeline/run-snowpack.ts [season]

import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegion, ROOT, seasonRange } from "./lib/region.ts";
import { readSmetHeader } from "./lib/smet.ts";
import { iniFile, lastTimestamp, runSnowpack, SLOPES, snoFile } from "./lib/snowpack.ts";

function main() {
  const region = loadRegion();
  const seasonId = process.argv[2] ?? Object.keys(region.seasons)[0];
  const { start, end } = seasonRange(region, seasonId);

  const runDir = join(ROOT, "model", "runs", seasonId);
  const inDir = join(runDir, "input");
  const outDir = join(runDir, "output");
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(inDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  for (const { code } of region.stations) {
    const smet = join(ROOT, "model", "input", seasonId, `${code}.smet`);
    if (!existsSync(smet)) throw new Error(`Missing ${smet}; run "npm run fetch:imis -- ${seasonId}" first`);
    copyFileSync(smet, join(inDir, `${code}.smet`));
    const h = readSmetHeader(smet);
    for (const s of SLOPES) {
      const angle = s.angle < 0 ? region.virtual_slope_angle_deg : s.angle;
      const id = s.sector === 0 ? code : `${code}${s.sector}`;
      writeFileSync(
        join(inDir, `${id}.sno`),
        snoFile(id, `${h.station_name} ${s.name}`, h.latitude, h.longitude, h.altitude, start, angle, s.azimuth),
      );
    }
  }
  writeFileSync(join(runDir, "io.ini"), iniFile(region));

  // SNOWPACK stops with an error if the end date is past the data, so end at the last full
  // hour that every station has data for.
  const lastData = Math.min(
    end.getTime(),
    ...region.stations.map((s) => lastTimestamp(join(inDir, `${s.code}.smet`)).getTime()),
  );
  const endHour = new Date(Math.floor(lastData / 3600e3) * 3600e3);
  runSnowpack(runDir, endHour);
  console.log(`Done. Output in ${outDir}`);
}

main();
