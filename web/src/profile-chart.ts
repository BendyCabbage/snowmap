// Snow profile chart in the convention of a field snow pit card: hand-hardness bars grow
// leftwards from the right edge, layers are filled with the international (ICSSG) grain-type
// colours, and snow temperature runs along a top axis with 0 °C at the right.

import type { ProfileOut } from "../../shared/data-format.ts";
import { instabilityColor } from "./layers.ts";

const SVG = "http://www.w3.org/2000/svg";

// International Classification for Seasonal Snow on the Ground colours, softened slightly.
export const GRAINS: Record<number, { code: string; name: string; color: string }> = {
  1: { code: "PP", name: "New snow", color: "#5ccf5c" },
  2: { code: "DF", name: "Decomposing new snow", color: "#2f8a3f" },
  3: { code: "RG", name: "Rounded grains", color: "#f2b5c1" },
  4: { code: "FC", name: "Faceted crystals", color: "#97c6e3" },
  5: { code: "DH", name: "Depth hoar", color: "#2f58d0" },
  6: { code: "SH", name: "Surface hoar", color: "#dc43dc" },
  7: { code: "MF", name: "Melt forms", color: "#e23b36" },
  8: { code: "IF", name: "Ice", color: "#5fd0df" },
  9: { code: "FCxr", name: "Rounding facets", color: "#c4dcee" },
};
export const CRUST = { code: "MFcr", name: "Melt-freeze crust", color: "#a32121" };

export function grainOf(code: number) {
  if (code === 772) return CRUST;
  return GRAINS[Math.floor(code / 100)] ?? { code: "?", name: `Code ${code}`, color: "#bbbbbb" };
}

const HARDNESS = ["", "F", "4F", "1F", "P", "K", "I"];
const HARDNESS_NAMES = ["", "fist", "four fingers", "one finger", "pencil", "knife", "ice"];

function el<K extends keyof SVGElementTagNameMap>(name: K, attrs: Record<string, string | number>, parent?: Element) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  parent?.appendChild(node);
  return node;
}

function niceStep(range: number): number {
  for (const s of [10, 20, 25, 50, 100]) if (range / s <= 6) return s;
  return 200;
}

export function renderProfileChart(p: ProfileOut): SVGSVGElement {
  const W = 360;
  const H = 380;
  const m = { top: 34, right: 12, bottom: 34, left: 52 };
  const strip = { x: m.left - 11, w: 8 }; // P_unstable column, left of the layers
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const L = p.layers;
  const n = L.top.length;

  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "profile-chart", role: "img" });
  const weakTxt = p.weakLayer ? `, least stable layer ${p.weakLayer.depth} cm below the surface` : "";
  svg.setAttribute("aria-label", `Simulated snow profile, ${p.hs} cm deep with ${n} layers${weakTxt}.`);

  const hMax = Math.max(30, Math.ceil((p.hs * 1.08) / 10) * 10);
  const yOf = (cm: number) => m.top + ph - (cm / hMax) * ph;
  const right = m.left + pw;
  const xHard = (hh: number) => right - (Math.min(hh, 6) / 6) * pw;

  // Grid and axes
  const grid = el("g", { class: "grid" }, svg);
  for (let k = 1; k <= 6; k++) {
    el("line", { x1: xHard(k), x2: xHard(k), y1: m.top, y2: m.top + ph }, grid);
    const t = el("text", { x: xHard(k), y: H - m.bottom + 16, "text-anchor": "middle", class: "tick" }, svg);
    t.textContent = HARDNESS[k];
    el("title", {}, t).textContent = `Hand hardness: ${HARDNESS_NAMES[k]}`;
  }
  const axisLabel = el("text", { x: right, y: H - 4, "text-anchor": "end", class: "axis-label" }, svg);
  axisLabel.textContent = "Hand hardness";

  const step = niceStep(hMax);
  for (let cm = 0; cm <= hMax; cm += step) {
    el("line", { x1: m.left, x2: right, y1: yOf(cm), y2: yOf(cm) }, grid);
    const t = el("text", { x: strip.x - 4, y: yOf(cm) + 4, "text-anchor": "end", class: "tick" }, svg);
    t.textContent = String(cm);
  }
  const yLabel = el("text", { x: 4, y: m.top - 8, class: "axis-label" }, svg);
  yLabel.textContent = "cm";

  if (n === 0) {
    const t = el("text", { x: m.left + pw / 2, y: m.top + ph / 2, "text-anchor": "middle", class: "empty" }, svg);
    t.textContent = "No snow";
    return svg;
  }

  // Layers
  const layers = el("g", { class: "layers" }, svg);
  for (let i = 0; i < n; i++) {
    const bottom = i === 0 ? 0 : L.top[i - 1];
    const g = grainOf(L.gt[i]);
    const hh = Math.max(L.hh[i], 0.5);
    const rect = el(
      "rect",
      {
        x: xHard(hh),
        y: yOf(L.top[i]),
        width: right - xHard(hh),
        height: Math.max(0.6, yOf(bottom) - yOf(L.top[i])),
        fill: g.color,
      },
      layers,
    );
    const depth = p.hs - L.top[i];
    const pu = L.p[i];
    const info =
      `${g.name} (${g.code}), ${L.gs[i]} mm, ${L.rho[i]} kg/m³, ${L.T[i]} °C` +
      `, hardness ${HARDNESS[Math.round(L.hh[i])] ?? "?"}, ${depth.toFixed(0)}–${(p.hs - bottom).toFixed(0)} cm below the surface` +
      (pu === null ? "" : `, instability ${pu.toFixed(2)}`);
    el("title", {}, rect).textContent = info;
    if (pu !== null) {
      const cell = el(
        "rect",
        {
          x: strip.x,
          y: yOf(L.top[i]),
          width: strip.w,
          height: Math.max(0.6, yOf(bottom) - yOf(L.top[i])),
          fill: instabilityColor(pu),
        },
        layers,
      );
      el("title", {}, cell).textContent = `Instability (SLF model) ${pu.toFixed(2)}: ${info}`;
    }
  }

  // Temperature, top axis, 0 °C at the right edge
  const tMinData = Math.min(...L.T);
  const tMin = Math.min(-10, Math.floor(tMinData / 5) * 5);
  const xT = (T: number) => right - (Math.min(0, T) / tMin) * pw;
  for (let T = tMin; T <= 0; T += 5) {
    const t = el("text", { x: xT(T), y: m.top - 8, "text-anchor": "middle", class: "tick temp" }, svg);
    t.textContent = String(T);
  }
  const tLabel = el("text", { x: right, y: 12, "text-anchor": "end", class: "axis-label temp" }, svg);
  tLabel.textContent = "Temperature °C";
  const pts = L.T.map((T, i) => {
    const bottom = i === 0 ? 0 : L.top[i - 1];
    return `${xT(T).toFixed(1)},${yOf((bottom + L.top[i]) / 2).toFixed(1)}`;
  });
  el("polyline", { points: pts.join(" "), class: "temp-line" }, svg);

  // Surface line
  el("line", { x1: m.left, x2: right, y1: yOf(p.hs), y2: yOf(p.hs), class: "surface" }, svg);

  // Weak layer bracket
  if (p.weakLayer) {
    const z = p.hs - p.weakLayer.depth;
    const y = yOf(z);
    const g = el("g", { class: "weak" }, svg);
    el("line", { x1: m.left, x2: right, y1: y, y2: y }, g);
    el("path", { d: `M ${m.left + 8} ${y - 7} L ${m.left} ${y - 7} L ${m.left} ${y + 7} L ${m.left + 8} ${y + 7}` }, g);
    const label = el("text", { x: m.left + 12, y: y - 5 }, g);
    label.textContent = `Least stable layer, ${p.weakLayer.depth.toFixed(0)} cm down`;
  }

  // Surface hoar on top
  if (p.surfaceHoarMm) {
    const label = el("text", { x: right, y: yOf(p.hs) - 6, "text-anchor": "end", class: "sh" }, svg);
    label.textContent = `Surface hoar ${p.surfaceHoarMm} mm`;
  }

  return svg;
}

/** The grain types present in the profile, top to bottom, for the legend. */
export function grainsPresent(p: ProfileOut) {
  const seen = new Map<string, { code: string; name: string; color: string }>();
  for (let i = p.layers.gt.length - 1; i >= 0; i--) {
    const g = grainOf(p.layers.gt[i]);
    if (!seen.has(g.code)) seen.set(g.code, g);
  }
  return [...seen.values()];
}
