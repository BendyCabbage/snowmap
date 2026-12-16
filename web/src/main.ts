import "@fontsource/barlow-semi-condensed/400.css";
import "@fontsource/barlow-semi-condensed/500.css";
import "@fontsource/barlow-semi-condensed/600.css";
import "./style.css";

import * as THREE from "three";
import type { SeasonIndex } from "../../shared/data-format.ts";
import { loadDay, loadRegions, loadSeason, loadTerrain, type Terrain } from "./data.ts";
import { concernColor, LAYERS, paintLayer, primaryStation, profileLookup, type LayerId } from "./layers.ts";
import { BULLETIN_URL, bulletinSummaryHtml } from "./bulletin.ts";
import { profileLabel, renderPanel } from "./panel.ts";
import { TerrainView, type PickedCell } from "./terrain.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface State {
  regionId: string;
  terrain: Terrain;
  view: TerrainView;
  season: SeasonIndex | null;
  lookup: number[][] | null;
  dateIdx: number;
  layer: LayerId;
  picked: PickedCell | null;
}

const dateFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Zurich",
});
const timeFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zurich" });
const runFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Zurich",
});
const zurichDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }); // YYYY-MM-DD

const STALE_AFTER_H = 30; // the pipeline runs once a day

/** Warn when a live season's data has not been refreshed, so old conditions are not taken as current. */
function renderStaleness(meta: Terrain["meta"]) {
  const box = $("stale");
  const generated = new Date(meta.generated);
  const ageH = (Date.now() - generated.getTime()) / 3600e3;
  box.hidden = !(meta.live && ageH > STALE_AFTER_H);
  if (box.hidden) return;
  box.innerHTML =
    `Not updated since ${dateFmt.format(generated)}. Snow conditions will have changed: read the ` +
    `<a href="${BULLETIN_URL}" target="_blank" rel="noopener">SLF avalanche bulletin</a>.`;
}

function isForecast(season: SeasonIndex, i: number): boolean {
  return season.forecastFrom !== undefined && i >= season.forecastFrom;
}

/** Note shown on forecast days, in the panel. */
function forecastNotice(season: SeasonIndex): string {
  const f = season.forecast;
  const run = f?.initialised ? ` (weather model run ${runFmt.format(new Date(f.initialised))})` : "";
  return `Forecast: SNOWPACK driven by ${f?.source ?? "a weather forecast"}${run}, not by station measurements. New snow comes from forecast precipitation, so treat amounts as rough.`;
}

let state: State;
let panelRequest = 0;

function repaint() {
  paintLayer(state.view.overlayData, state.layer, state.terrain, state.season, state.lookup, state.dateIdx);
  state.view.setOverlayUpdated(state.layer !== "photo");
}

function renderLayerControls() {
  const box = $("layer-buttons");
  box.innerHTML = "";
  for (const l of LAYERS) {
    const b = document.createElement("button");
    b.type = "button";
    b.role = "radio";
    b.textContent = l.name;
    b.setAttribute("aria-checked", String(l.id === state.layer));
    b.addEventListener("click", () => {
      state.layer = l.id;
      renderLayerControls();
      repaint();
    });
    box.appendChild(b);
  }
  const def = LAYERS.find((l) => l.id === state.layer)!;
  const legend = $("legend");
  const scale = def.scale
    ? (() => {
        const { stops, unit, bands } = def.scale;
        const n = stops.length - 1;
        const gradient = stops.map(([, c], k) => `${c} ${((k / n) * 100).toFixed(1)}%`).join(", ");
        const deg = unit === "°";
        if (bands) {
          const pos = (v: number) => (((v - stops[0][0]) / (stops[n][0] - stops[0][0])) * 100).toFixed(1);
          const marks = bands.slice(1).map((b) => `<i style="left:${pos(b.from)}%"></i>`).join("");
          const labels = bands.map((b) => `<span style="left:${pos((b.from + b.to) / 2)}%">${b.label}</span>`).join("");
          return `<div class="scale"><div class="scale-bar" style="background:linear-gradient(to right, ${gradient})">${marks}</div><div class="scale-ticks">${labels}</div></div>`;
        }
        const ticks = stops
          .map(([v], k) => {
            let label = (k === 0 && v === 1 ? "0" : String(v)) + (deg ? "°" : "");
            if (k === n) label += "+";
            const edge = k === 0 ? "first" : k === n ? "last" : "";
            const at = k === n ? "right:0" : `left:${((k / n) * 100).toFixed(1)}%`;
            return `<span class="${edge}" style="${at}">${label}</span>`;
          })
          .join("");
        return `<div class="scale"><div class="scale-bar" style="background:linear-gradient(to right, ${gradient})"></div><div class="scale-ticks">${ticks}</div></div>`;
      })()
    : "";
  legend.innerHTML =
    `<p class="legend-title">${def.legendTitle}${def.scale?.unit && def.scale.unit !== "°" ? ` (${def.scale.unit})` : ""}</p>` +
    scale +
    (def.legend.length
      ? `<ul>${def.legend.map((i) => `<li><span style="background:${i.color}"></span>${i.label}</li>`).join("")}</ul>`
      : "") +
    (def.note ? `<p class="legend-note">${def.note}</p>` : "");
}

/** Profile the timeline strip follows: the picked cell's, or the top station's north slope. */
function stripProfile(): { index: number; label: string } | null {
  const { season, lookup, terrain } = state;
  if (!season || !lookup) return null;
  const stations = terrain.meta.stations;
  if (state.picked) {
    const st = primaryStation(terrain, state.picked.cell);
    const sec = terrain.sector[state.picked.cell];
    return { index: lookup[st][sec], label: profileLabel(stations[st], sec) };
  }
  const top = stations.length - 1;
  return { index: lookup[top][1], label: profileLabel(stations[top], 1) };
}

function renderTimeline() {
  const { season } = state;
  const slider = $<HTMLInputElement>("date");
  const label = $("date-label");
  if (!season) {
    label.textContent = "No model data for this season";
    $("bulletin").innerHTML = "";
    return;
  }
  slider.max = String(season.dates.length - 1);
  slider.value = String(state.dateIdx);
  const time = new Date(season.times[state.dateIdx]);
  label.textContent = `${dateFmt.format(time)}, ${timeFmt.format(time)}`;
  $("forecast-badge").hidden = !isForecast(season, state.dateIdx);
  $("bulletin").innerHTML = bulletinSummaryHtml(season.bulletins?.[state.dateIdx], isForecast(season, state.dateIdx));

  const canvas = $<HTMLCanvasElement>("concern-strip");
  const sp = stripProfile();
  $("strip-caption").textContent = sp ? `Model concern by day: ${sp.label}` : "";
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(14 * dpr);
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, 14);
  if (!sp) return;
  const n = season.dates.length;
  const scores = season.score[sp.index];
  for (let i = 0; i < n; i++) {
    const x0 = (i / n) * w;
    const bw = Math.max(1, w / n - 0.5);
    const color = concernColor(scores[i]);
    ctx.fillStyle = color;
    if (isForecast(season, i)) {
      // Forecast days: a thinner bar with an outline, so they read as less certain.
      ctx.globalAlpha = 0.55;
      ctx.fillRect(x0, 5, bw, 4);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = color;
      ctx.strokeRect(x0 + 0.5, 3.5, bw - 1, 7);
    } else {
      ctx.fillRect(x0, 3, bw, 8);
    }
  }
  const xs = ((state.dateIdx + 0.5) / n) * w;
  ctx.fillStyle = "#1f2a36";
  ctx.fillRect(xs - 1, 0, 2, 14);
}

async function renderSelection() {
  const panel = $("panel");
  const { picked, season, lookup, terrain } = state;
  state.view.showMarker(picked);
  if (!picked) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const body = $("panel-body");
  if (!season || !lookup) {
    body.innerHTML = `<p class="note">No model data for this season.</p>`;
    return;
  }
  const st = primaryStation(terrain, picked.cell);
  const sec = terrain.sector[picked.cell];
  const ref = season.profiles[lookup[st][sec]];
  const request = ++panelRequest;
  try {
    const day = await loadDay(state.regionId, season.season, season.dates[state.dateIdx]);
    if (request !== panelRequest) return; // a newer click or date change won
    renderPanel(
      body,
      terrain,
      picked.x,
      picked.y,
      terrain.meta.stations[st],
      day.profiles[ref.id],
      season.bulletins?.[state.dateIdx],
      isForecast(season, state.dateIdx) ? forecastNotice(season) : null,
    );
  } catch (err) {
    if (request === panelRequest) body.innerHTML = `<p class="note">${(err as Error).message}</p>`;
  }
}

async function selectSeason(id: string) {
  state.season = await loadSeason(state.regionId, id);
  state.lookup = profileLookup(state.terrain, state.season);
  // Open on today if the season has it (often a forecast day: station data lags about a day),
  // otherwise on the last day.
  const today = state.season.dates.indexOf(zurichDate.format(new Date()));
  state.dateIdx = today >= 0 ? today : state.season.dates.length - 1;
  repaint();
  renderTimeline();
  void renderSelection();
}

function loadTexture(url: string): Promise<THREE.Texture> {
  return new Promise((resolve, reject) => new THREE.TextureLoader().load(url, resolve, undefined, () => reject(new Error(`Could not load ${url}`))));
}

async function main() {
  const regions = await loadRegions();
  const regionId = regions[0].id;
  const terrain = await loadTerrain(regionId);
  const imagery = await loadTexture(terrain.imageryUrl);
  const view = new TerrainView($("scene"), terrain, imagery);
  state = { regionId, terrain, view, season: null, lookup: null, dateIdx: 0, layer: "concern", picked: null };

  $("region-name").textContent = terrain.meta.regionName;
  document.title = `${terrain.meta.regionName} snowpack`;

  const seasonSelect = $<HTMLSelectElement>("season");
  for (const s of terrain.meta.seasons) {
    const o = document.createElement("option");
    o.value = s.id;
    o.textContent = `Winter ${s.id}`;
    seasonSelect.appendChild(o);
  }
  seasonSelect.addEventListener("change", () => void selectSeason(seasonSelect.value));

  const slider = $<HTMLInputElement>("date");
  slider.addEventListener("input", () => {
    state.dateIdx = Number(slider.value);
    repaint();
    renderTimeline();
    void renderSelection();
  });

  view.onPick = (p) => {
    state.picked = p;
    renderTimeline();
    void renderSelection();
  };
  const closePanel = () => {
    state.picked = null;
    renderTimeline();
    void renderSelection();
  };
  $("panel-close").addEventListener("click", closePanel);
  const needle = $("nav-needle");
  view.onHeading = (heading) => (needle.style.transform = `rotate(${heading}rad)`);
  view.onHeading(view.controls.view.heading);
  $("nav-north").addEventListener("click", () => view.controls.faceNorth());
  $("nav-zoom-in").addEventListener("click", () => view.controls.zoomBy(-1));
  $("nav-zoom-out").addEventListener("click", () => view.controls.zoomBy(1));
  $("nav-home").addEventListener("click", () => view.resetView());
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.picked) closePanel();
  });
  window.addEventListener("resize", () => renderTimeline());

  renderLayerControls();
  renderStaleness(terrain.meta);
  if (terrain.meta.seasons.length) await selectSeason(terrain.meta.seasons[0].id);
  else renderTimeline();

  const attribution = document.createElement("details");
  attribution.className = "attribution";
  const summary = document.createElement("summary");
  summary.textContent = "Data: SLF, swisstopo, MeteoSwiss";
  const list = document.createElement("ul");
  for (const { text, url } of terrain.meta.attribution) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = text;
    li.appendChild(a);
    list.appendChild(li);
  }
  attribution.append(summary, list);
  document.body.appendChild(attribution);
  $("loading").remove();
}

main().catch((err) => {
  const box = $("loading");
  box.classList.add("error");
  box.textContent = (err as Error).message;
  console.error(err);
});
