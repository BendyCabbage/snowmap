import { SECTORS, type BulletinSummary, type ProfileOut, type StationInfo } from "../../shared/data-format.ts";
import { bulletinAtHtml } from "./bulletin.ts";
import type { Terrain } from "./data.ts";
import { CONCERN_NAMES, concernColor, formatScore, INSTABILITY_STOPS } from "./layers.ts";
import { grainsPresent, renderProfileChart } from "./profile-chart.ts";

const ASPECTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
const SECTOR_WORDS = ["flat field", "north-facing", "east-facing", "south-facing", "west-facing"];

export function aspectDegrees(t: Terrain, x: number, y: number): number {
  const { width: w, height: h } = t.meta;
  const z = (xx: number, yy: number) => t.dem[Math.min(h - 1, Math.max(0, yy)) * w + Math.min(w - 1, Math.max(0, xx))];
  const dzdx = z(x + 1, y - 1) + 2 * z(x + 1, y) + z(x + 1, y + 1) - (z(x - 1, y - 1) + 2 * z(x - 1, y) + z(x - 1, y + 1));
  const dzdy = z(x - 1, y - 1) + 2 * z(x, y - 1) + z(x + 1, y - 1) - (z(x - 1, y + 1) + 2 * z(x, y + 1) + z(x + 1, y + 1));
  return ((Math.atan2(-dzdx, -dzdy) * 180) / Math.PI + 360) % 360;
}

function compass(deg: number): string {
  return COMPASS[Math.round(deg / 45) % 8];
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const fmtInt = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
const fmtDrift = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });

export function placeHeading(t: Terrain, x: number, y: number): string {
  const cell = y * t.meta.width + x;
  const elev = `${fmtInt.format(t.dem[cell])} m`;
  const slope = t.slope[cell];
  if (slope < t.meta.flatBelowDeg) return `${elev}, nearly flat (${slope}°)`;
  return `${elev}, ${slope}° slope facing ${compass(aspectDegrees(t, x, y))}`;
}

export function profileLabel(station: StationInfo, sector: number): string {
  return sector === 0 ? `${station.label} flat field` : `${station.label} ${SECTORS[sector]}-facing slope`;
}

export function renderPanel(
  body: HTMLElement,
  t: Terrain,
  x: number,
  y: number,
  station: StationInfo,
  p: ProfileOut,
  bulletin: BulletinSummary | null | undefined,
  notice: string | null = null,
): void {
  const cell = y * t.meta.width + x;
  const slope = t.slope[cell];
  const aspect = slope < t.meta.flatBelowDeg ? null : ASPECTS[Math.round(aspectDegrees(t, x, y) / 45) % 8];
  const level = p.level;
  const source =
    p.sector === 0
      ? `${esc(station.label)} station (${fmtInt.format(station.elevation)} m), flat study plot`
      : `${esc(station.label)} station (${fmtInt.format(station.elevation)} m), ${SECTOR_WORDS[p.sector]} ${p.slopeAngle}° virtual slope`;
  const terrainNote =
    slope < 25
      ? `<p class="note">This spot is ${slope}°. Slopes under 30° rarely release, but check what is above you.</p>`
      : "";

  const weak = p.weakLayer
    ? `<div class="weak-callout">
        <h3>Least stable layer</h3>
        <p>${esc(p.weakLayer.grain[0].toUpperCase() + p.weakLayer.grain.slice(1))}, ${p.weakLayer.depth.toFixed(0)} cm below the surface${p.weakLayer.persistent ? ". This grain type can stay weak for weeks." : "."}</p>
        <dl>
          <div><dt>Instability (SLF model)</dt><dd>${p.weakLayer.pUnstable.toFixed(2)}<span>0 to 1; 0.77 and up counts as unstable</span></dd></div>
          <div><dt>Skier stability (Sk38)</dt><dd>${p.weakLayer.sk38.toFixed(2)}<span>under 1 is weak</span></dd></div>
          ${p.weakLayer.ccl !== null ? `<div><dt>Critical cut length</dt><dd>${p.weakLayer.ccl < 0.01 ? "under 0.01" : p.weakLayer.ccl.toFixed(2)} m<span>under 0.4 m, cracks spread easily</span></dd></div>` : ""}
        </dl>
      </div>`
    : "";

  body.innerHTML = `
    <h2>${placeHeading(t, x, y)}</h2>
    <p class="source">Simulated from ${source}</p>
    ${notice ? `<p class="forecast-note">${esc(notice)}</p>` : ""}
    ${terrainNote}
    <div class="concern concern-${level}">
      <span class="concern-swatch" style="background:${concernColor(p.score)}"></span>
      <div>
        <p class="concern-level">Model concern: ${CONCERN_NAMES[level]}${level > 0 ? `<span class="concern-score" title="Concern score on a 1 to 3 scale: under 1.5 low, 1.5 to 2.5 moderate, above high">${formatScore(p.score)} / 3</span>` : ""}</p>
        ${p.problems.length ? `<p class="problems">${p.problems.map((x) => `<span>${esc(x)}</span>`).join("")}</p>` : ""}
      </div>
    </div>
    <ul class="reasons">${p.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    ${bulletinAtHtml(bulletin, t.dem[cell], aspect)}
    ${weak}
    <dl class="stats">
      <div><dt>Snow depth</dt><dd>${fmtInt.format(p.hs)} cm</dd></div>
      <div><dt>New snow, 24 h</dt><dd>${fmtInt.format(p.hn24)} cm</dd></div>
      <div><dt>New snow, 3 days</dt><dd>${fmtInt.format(p.hn72)} cm</dd></div>
      <div><dt>Wind drift, 7 days</dt><dd>${fmtDrift.format(p.drift168)} cm</dd></div>
    </dl>
    <figure class="chart"></figure>
    <ul class="grain-legend"></ul>
  `;
  body.querySelector(".chart")!.appendChild(renderProfileChart(p));
  const legend = body.querySelector(".grain-legend")!;
  for (const g of grainsPresent(p)) {
    const li = document.createElement("li");
    li.innerHTML = `<span style="background:${g.color}"></span>${esc(g.name)} <abbr>${g.code}</abbr>`;
    legend.appendChild(li);
  }
  if (p.layers.p.some((v) => v !== null)) {
    const li = document.createElement("li");
    const stops = INSTABILITY_STOPS.map(([v, c]) => `${c} ${v * 100}%`).join(", ");
    li.innerHTML = `<span style="background:linear-gradient(to right, ${stops})"></span>Left strip: layer instability, SLF model (0 to 1)`;
    legend.appendChild(li);
  }
}
