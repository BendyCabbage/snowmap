// Download swisstopo terrain and imagery for the region and resample the terrain to the model grid.
//
// - swissALTI3D 2 m tiles (1 km x 1 km cloud-optimised GeoTIFFs in LV95), averaged to grid_resolution_m
// - SWISSIMAGE orthophoto from the swisstopo WMS, one JPEG covering the bbox
//
// Output (model/terrain/<region>/):
//   dem.f32       Float32 elevations, row-major, north row first; NaN where no data
//   dem.json      grid metadata
//   imagery.jpg   orthophoto exactly covering the bbox
//
// Source: Federal Office of Topography swisstopo (open data, attribution required).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fromArrayBuffer } from "geotiff";
import { loadRegion, ROOT } from "./lib/region.ts";
import { lv95ToWgs84 } from "./lib/swisscoords.ts";

const STAC = "https://data.geo.admin.ch/api/stac/v0.9/collections/ch.swisstopo.swissalti3d/items";
const WMS = "https://wms.geo.admin.ch/";
const TILE_M = 1000;
const TILE_RES = 2; // metres per pixel of the downloaded tiles

interface StacItem {
  id: string; // e.g. swissalti3d_2019_2776-1185
  assets: Record<string, { href: string; "eo:gsd"?: number; type: string }>;
}

async function listTiles(minE: number, minN: number, maxE: number, maxN: number): Promise<Map<string, string>> {
  const sw = lv95ToWgs84(minE, minN);
  const ne = lv95ToWgs84(maxE, maxN);
  let url: string | undefined = `${STAC}?bbox=${sw.lon},${sw.lat},${ne.lon},${ne.lat}&limit=100`;
  // tile key "2776-1185" -> [year, href]; keep the newest survey of each tile
  const best = new Map<string, [number, string]>();
  while (url) {
    const page: { features: StacItem[]; links: { rel: string; href: string }[] } = await (await fetch(url)).json();
    for (const item of page.features) {
      const m = item.id.match(/_(\d{4})_(\d{4})-(\d{4})$/);
      if (!m) continue;
      const [year, e, n] = [Number(m[1]), Number(m[2]) * 1000, Number(m[3]) * 1000];
      if (e + TILE_M <= minE || e >= maxE || n + TILE_M <= minN || n >= maxN) continue;
      const asset = Object.values(item.assets).find((a) => a["eo:gsd"] === TILE_RES && a.type.includes("geotiff"));
      if (!asset) continue;
      const key = `${m[2]}-${m[3]}`;
      const prev = best.get(key);
      if (!prev || prev[0] < year) best.set(key, [year, asset.href]);
    }
    url = page.links.find((l) => l.rel === "next")?.href;
  }
  return new Map([...best].map(([k, [, href]]) => [k, href]));
}

async function cachedDownload(url: string, dest: string): Promise<ArrayBuffer> {
  if (!existsSync(dest)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  }
  const buf = readFileSync(dest);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

async function main() {
  const region = loadRegion();
  const { minE, minN, maxE, maxN } = region.bbox_lv95;
  const res = region.grid_resolution_m;
  if (res % TILE_RES !== 0 || TILE_M % res !== 0) throw new Error("grid_resolution_m must divide 1000 and be a multiple of 2");
  const width = (maxE - minE) / res;
  const height = (maxN - minN) / res;

  const outDir = join(ROOT, "model", "terrain", region.id);
  const tileDir = join(ROOT, "model", "raw", "swissalti3d");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(tileDir, { recursive: true });

  const tiles = await listTiles(minE, minN, maxE, maxN);
  const expected = ((maxE - minE) / TILE_M) * ((maxN - minN) / TILE_M);
  console.log(`swissALTI3D: ${tiles.size} of ${expected} tiles found`);

  const sum = new Float64Array(width * height);
  const count = new Uint16Array(width * height);

  let done = 0;
  for (const [key, href] of tiles) {
    const [te, tn] = key.split("-").map((v) => Number(v) * 1000);
    const buf = await cachedDownload(href, join(tileDir, href.split("/").pop()!));
    const tiff = await fromArrayBuffer(buf);
    const img = await tiff.getImage();
    const [ox, oy] = img.getOrigin();
    if (Math.round(ox) !== te || Math.round(oy) !== tn + TILE_M) {
      throw new Error(`${key}: unexpected origin ${ox},${oy}`);
    }
    const w = img.getWidth();
    const h = img.getHeight();
    const [raster] = (await img.readRasters()) as unknown as Float32Array[];
    const noData = img.getGDALNoData();
    for (let py = 0; py < h; py++) {
      const n = tn + TILE_M - (py + 0.5) * TILE_RES;
      const gy = Math.floor((maxN - n) / res);
      if (gy < 0 || gy >= height) continue;
      for (let px = 0; px < w; px++) {
        const e = te + (px + 0.5) * TILE_RES;
        const gx = Math.floor((e - minE) / res);
        if (gx < 0 || gx >= width) continue;
        const v = raster[py * w + px];
        if (v === noData || !Number.isFinite(v)) continue;
        sum[gy * width + gx] += v;
        count[gy * width + gx]++;
      }
    }
    done++;
    if (done % 8 === 0 || done === tiles.size) console.log(`  ${done}/${tiles.size} tiles`);
  }

  const dem = new Float32Array(width * height);
  let missing = 0;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < dem.length; i++) {
    if (count[i] === 0) {
      dem[i] = NaN;
      missing++;
    } else {
      dem[i] = sum[i] / count[i];
      lo = Math.min(lo, dem[i]);
      hi = Math.max(hi, dem[i]);
    }
  }
  if (missing > 0) console.warn(`  warning: ${missing} grid cells have no elevation data`);

  writeFileSync(join(outDir, "dem.f32"), Buffer.from(dem.buffer));
  writeFileSync(
    join(outDir, "dem.json"),
    JSON.stringify(
      { crs: "EPSG:2056", minE, minN, maxE, maxN, resolution: res, width, height, minElevation: lo, maxElevation: hi },
      null,
      2,
    ),
  );
  console.log(`DEM ${width}x${height} at ${res} m, ${lo.toFixed(0)}-${hi.toFixed(0)} m`);

  const px = region.imagery_px;
  const wmsUrl =
    `${WMS}?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&LAYERS=ch.swisstopo.swissimage&STYLES=` +
    `&CRS=EPSG:2056&BBOX=${minE},${minN},${maxE},${maxN}&WIDTH=${px}&HEIGHT=${px}&FORMAT=image/jpeg`;
  const imgPath = join(outDir, "imagery.jpg");
  if (!existsSync(imgPath)) {
    console.log("Downloading SWISSIMAGE orthophoto");
    const r = await fetch(wmsUrl);
    if (!r.ok || !r.headers.get("content-type")?.startsWith("image/")) throw new Error(`WMS failed: ${r.status}`);
    writeFileSync(imgPath, Buffer.from(await r.arrayBuffer()));
  }
  console.log(`Done. Output in ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
