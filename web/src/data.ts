import { CELL_PLANES, type DayFile, type SeasonIndex, type TerrainMeta } from "../../shared/data-format.ts";

export interface Terrain {
  meta: TerrainMeta;
  dem: Float32Array;
  slope: Uint8Array;
  sector: Uint8Array;
  stationLo: Uint8Array;
  stationHi: Uint8Array;
  weight: Uint8Array; // 0..255 towards stationHi
  imageryUrl: string;
}

async function fetchOk(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (HTTP ${res.status}). Run "npm run pipeline" to generate the data.`);
  return res;
}

export async function loadTerrain(regionId: string): Promise<Terrain> {
  const base = `data/${regionId}`;
  const meta: TerrainMeta = await (await fetchOk(`${base}/terrain.json`)).json();
  const [demBuf, cellBuf] = await Promise.all([
    fetchOk(`${base}/dem.f32`).then((r) => r.arrayBuffer()),
    fetchOk(`${base}/cells.bin`).then((r) => r.arrayBuffer()),
  ]);
  const n = meta.width * meta.height;
  if (cellBuf.byteLength !== n * CELL_PLANES) throw new Error("cells.bin does not match terrain.json; rebuild the data");
  const plane = (k: number) => new Uint8Array(cellBuf, k * n, n);
  return {
    meta,
    dem: new Float32Array(demBuf),
    slope: plane(0),
    sector: plane(1),
    stationLo: plane(2),
    stationHi: plane(3),
    weight: plane(4),
    imageryUrl: `${base}/imagery.jpg`,
  };
}

export async function loadRegions(): Promise<{ id: string; name: string }[]> {
  return (await fetchOk("data/regions.json")).json();
}

export async function loadSeason(regionId: string, season: string): Promise<SeasonIndex> {
  return (await fetchOk(`data/${regionId}/${season}/index.json`)).json();
}

const dayCache = new Map<string, Promise<DayFile>>();

export function loadDay(regionId: string, season: string, date: string): Promise<DayFile> {
  const key = `${regionId}/${season}/${date}`;
  let p = dayCache.get(key);
  if (!p) {
    p = fetchOk(`data/${key.replace(/\/([^/]+)$/, "/days/$1")}.json`).then((r) => r.json());
    p.catch(() => dayCache.delete(key));
    dayCache.set(key, p);
  }
  return p;
}
