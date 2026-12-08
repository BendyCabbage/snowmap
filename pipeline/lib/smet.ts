import { readFileSync } from "node:fs";

export interface SmetHeader {
  station_id: string;
  station_name: string;
  latitude: number;
  longitude: number;
  altitude: number;
  fields: string[];
  nodata: number;
}

export function readSmetHeader(path: string): SmetHeader {
  const text = readFileSync(path, "utf8");
  const end = text.indexOf("[DATA]");
  const kv: Record<string, string> = {};
  for (const line of text.slice(0, end).split("\n")) {
    const m = line.match(/^\s*([A-Za-z_]+)\s*=\s*(.*?)\s*(;.*)?$/);
    if (m) kv[m[1]] = m[2];
  }
  return {
    station_id: kv.station_id,
    station_name: kv.station_name ?? kv.station_id,
    latitude: Number(kv.latitude),
    longitude: Number(kv.longitude),
    altitude: Number(kv.altitude),
    fields: (kv.fields ?? "").split(/\s+/),
    nodata: Number(kv.nodata ?? -999),
  };
}

/** Parse the data section of a SMET file into column arrays keyed by field name. */
export function readSmetData(path: string): { header: SmetHeader; time: string[]; cols: Record<string, number[]> } {
  const header = readSmetHeader(path);
  const text = readFileSync(path, "utf8");
  const body = text.slice(text.indexOf("[DATA]") + 6).trim().split("\n");
  const time: string[] = [];
  const cols: Record<string, number[]> = {};
  const fields = header.fields.slice(1);
  for (const f of fields) cols[f] = [];
  for (const line of body) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    time.push(parts[0]);
    for (let i = 0; i < fields.length; i++) {
      const v = Number(parts[i + 1]);
      cols[fields[i]].push(v === header.nodata ? NaN : v);
    }
  }
  return { header, time, cols };
}
