import { SECTORS, type BulletinSummary, type ProfileOut, type StationInfo } from "../../shared/data-format.ts";
import { bulletinAtHtml } from "./bulletin.ts";
import type { Terrain } from "./data.ts";
import { CONCERN_NAMES, concernFieldColors, formatScore, INSTABILITY_STOPS } from "./layers.ts";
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

/** Plain-language verdict on the least stable layer from the three stability tests. */
function weakTests(w: NonNullable<ProfileOut["weakLayer"]>): { flagged: number; text: string } {
  const tests = [w.pUnstable >= 0.77, w.sk38 < 1, ...(w.ccl !== null ? [w.ccl < 0.4] : [])];
  const flagged = tests.filter(Boolean).length;
  const n = tests.length;
  const nWord = ["", "one", "two", "three"][n];
  const text =
    flagged === 0
      ? `None of the ${nWord} stability tests flag it as weak.`
      : flagged === n
        ? `All ${nWord} stability tests flag it as weak.`
        : `${["", "One", "Two"][flagged]} of the ${nWord} stability tests flag${flagged === 1 ? "s" : ""} it as weak.`;
  return { flagged, text };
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
  const levelName = CONCERN_NAMES[level];
  const verdict =
    level > 0
      ? `<p class="verdict-level">${levelName[0].toUpperCase()}${levelName.slice(1)} concern</p>
         <p class="verdict-meta">Model score ${formatScore(p.score)} of 3, not the avalanche danger level</p>`
      : `<p class="verdict-level">No model data</p>`;
  const problems = p.problems.length ? `<p class="verdict-problems">${p.problems.map((x) => `<span>${esc(x)}</span>`).join("")}</p>` : "";

  const w = p.weakLayer;
  const tests = w ? weakTests(w) : null;
  const weakCaption = w
    ? `<figcaption${tests!.flagged ? ' class="flagged"' : ""}><strong>${esc(w.grain[0].toUpperCase() + w.grain.slice(1))}, ${w.depth.toFixed(0)} cm down</strong>, is the least stable layer${w.persistent ? " and can stay weak for weeks" : ""}. ${tests!.text}</figcaption>`
    : "";
  const weakDetails = w
    ? `<dl class="tests">
        <div><dt>SLF instability</dt><dd>${w.pUnstable.toFixed(2)}</dd><dd class="hint">0.77 and up counts as unstable</dd></div>
        <div><dt>Skier stability (Sk38)</dt><dd>${w.sk38.toFixed(2)}</dd><dd class="hint">under 1 is weak</dd></div>
        ${w.ccl !== null ? `<div><dt>Critical cut length</dt><dd>${w.ccl < 0.01 ? "under 0.01" : w.ccl.toFixed(2)} m</dd><dd class="hint">under 0.4 m, cracks spread easily</dd></div>` : ""}
      </dl>`
    : "";

  const field = concernFieldColors(p.score);
  body.innerHTML = `
    <header class="verdict" style="--verdict-bg:${field.bg};--verdict-ink:${field.ink}">
      <h2>${placeHeading(t, x, y)}</h2>
      ${verdict}
      ${problems}
    </header>
    ${notice ? `<p class="forecast-note">Forecast day. New snow comes from a weather model, so treat amounts as rough.</p>` : ""}
    ${slope < 25 ? `<p class="note">This spot is ${slope}°. Slopes under 30° rarely release, but check what is above you.</p>` : ""}
    <ul class="reasons">${p.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    ${bulletinAtHtml(bulletin, t.dem[cell], aspect)}
    <figure class="chart">${weakCaption}</figure>
    <ul class="grain-legend"></ul>
    <dl class="stats">
      <div><dt>Snow depth</dt><dd>${fmtInt.format(p.hs)} cm</dd></div>
      <div><dt>New snow, 3 days</dt><dd>${fmtInt.format(p.hn72)} cm</dd><dd class="hint">${fmtInt.format(p.hn24)} cm in the last 24 h</dd></div>
      <div><dt>Wind drift, 7 days</dt><dd>${fmtDrift.format(p.drift168)} cm</dd></div>
    </dl>
    <details class="more">
      <summary>Model details</summary>
      ${weakDetails}
      <p>Simulated from ${source}.</p>
      ${notice ? `<p>${esc(notice)}</p>` : ""}
    </details>
  `;
  const chart = body.querySelector(".chart")!;
  chart.insertBefore(renderProfileChart(p), chart.firstChild);
  const legend = body.querySelector(".grain-legend")!;
  for (const g of grainsPresent(p)) {
    const li = document.createElement("li");
    li.innerHTML = `<span style="background:${g.color}"></span>${esc(g.name)}`;
    li.title = g.code;
    legend.appendChild(li);
  }
  if (p.layers.p.some((v) => v !== null)) {
    const li = document.createElement("li");
    const stops = INSTABILITY_STOPS.map(([v, c]) => `${c} ${v * 100}%`).join(", ");
    li.innerHTML = `<span style="background:linear-gradient(to right, ${stops})"></span>Left strip: layer instability`;
    legend.appendChild(li);
  }
}
