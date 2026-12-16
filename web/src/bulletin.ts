// The SLF avalanche bulletin for the selected day, shown next to the model so the two can be
// compared. Danger level colours (the European danger scale) are in style.css.

import type { BulletinSummary } from "../../shared/data-format.ts";

export const BULLETIN_URL = "https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/";

const DANGER_NAMES = ["", "Low", "Moderate", "Considerable", "High", "Very high"];
const SUBDIVISION: Record<string, string> = { minus: "−", plus: "+" };
const PERIOD: Record<string, string> = { earlier: "Morning: ", later: "Afternoon: " };
const PROBLEM_NAMES: Record<string, string> = {
  new_snow: "New snow",
  wind_slab: "Wind slab",
  persistent_weak_layers: "Persistent weak layer",
  wet_snow: "Wet snow",
  gliding_snow: "Gliding snow",
};
const ASPECT_ORDER = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

const fmtInt = new Intl.NumberFormat("en-GB");
const publishedFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Zurich",
});

function band(lower: number | null, upper: number | null): string {
  if (lower !== null && upper !== null) return `${fmtInt.format(lower)}–${fmtInt.format(upper)} m`;
  if (lower !== null) return `above ${fmtInt.format(lower)} m`;
  if (upper !== null) return `below ${fmtInt.format(upper)} m`;
  return "";
}

const inBand = (z: number, lower: number | null, upper: number | null) =>
  (lower === null || z >= lower) && (upper === null || z < upper);

function chip(level: number, subdivision: string | null): string {
  const text = `${level}${SUBDIVISION[subdivision ?? ""] ?? ""}`;
  return `<span class="danger-chip danger-${level}" aria-hidden="true">${text}</span>`;
}

function dangerText(level: number, subdivision: string | null): string {
  return `${DANGER_NAMES[level]} (${level}${SUBDIVISION[subdivision ?? ""] ?? ""})`;
}

/** One-line summary for the timeline: danger levels by elevation, then the named problems. */
export function bulletinSummaryHtml(b: BulletinSummary | null | undefined, future = false): string {
  if (!b) {
    const text = future ? "The SLF bulletin for this day is not out yet." : "No SLF bulletin for Davos on this day.";
    return `<span class="bulletin-none">${text}</span>`;
  }
  const ratings = b.ratings
    .map((r) => {
      const where = band(r.lower, r.upper);
      return `<span class="bulletin-rating">${chip(r.level, r.subdivision)}${PERIOD[r.period] ?? ""}${dangerText(r.level, r.subdivision)}${where ? ` ${where}` : ""}</span>`;
    })
    .join("");
  const problems = b.problems
    .filter((p) => PROBLEM_NAMES[p.type])
    .map((p) => {
      const aspects = ASPECT_ORDER.filter((a) => p.aspects.includes(a));
      const parts = [aspects.length && aspects.length < 8 ? aspects.join(" ") : "all aspects", band(p.lower, p.upper)].filter(Boolean);
      return `<span class="bulletin-problem">${PROBLEM_NAMES[p.type]}: ${parts.join(", ")}</span>`;
    })
    .join("");
  const published = `published ${publishedFmt.format(new Date(b.published))}`;
  return `<a class="bulletin-source" href="${BULLETIN_URL}" target="_blank" rel="noopener">SLF bulletin</a>${ratings}${problems}<span class="bulletin-published">${published[0].toUpperCase()}${published.slice(1)}</span>`;
}

function bulletinHere(chipHtml: string, text: string): string {
  return `<div class="bulletin-here">${chipHtml}<p>${text}</p></div>`;
}

/**
 * What the bulletin says for one elevation and aspect, for the profile panel. Always returns a
 * line, so the model's concern is never shown without pointing to the official forecast.
 */
export function bulletinAtHtml(
  b: BulletinSummary | null | undefined,
  elevation: number,
  aspect: string | null,
  future = false,
): string {
  const link = `<a href="${BULLETIN_URL}" target="_blank" rel="noopener">SLF bulletin</a>`;
  const noChip = `<span class="danger-chip danger-none" aria-hidden="true">–</span>`;
  const check = "Check the latest one before going into avalanche terrain.";
  if (!b) {
    const missing = future ? `The ${link} for this day is not out yet.` : `No ${link} for this day.`;
    return bulletinHere(noChip, `${missing} ${check}`);
  }
  const rating = b.ratings
    .filter((r) => inBand(elevation, r.lower, r.upper))
    .sort((a, c) => c.level - a.level)[0];
  if (!rating) return bulletinHere(noChip, `The ${link} gives no danger level for ${fmtInt.format(Math.round(elevation))} m.`);
  const named = b.problems
    .filter((p) => PROBLEM_NAMES[p.type] && inBand(elevation, p.lower, p.upper))
    .filter((p) => aspect === null || p.aspects.length === 0 || p.aspects.includes(aspect))
    .map((p) => PROBLEM_NAMES[p.type].toLowerCase());
  const where = aspect === null ? "this elevation" : `${aspect}-facing slopes at this elevation`;
  const problems = named.length
    ? `It names ${named.join(" and ")} for ${where}.`
    : `It names no avalanche problem for ${where}, which usually means the danger here is a little lower.`;
  return bulletinHere(
    chip(rating.level, rating.subdivision),
    `${link} for ${fmtInt.format(Math.round(elevation))} m: ${dangerText(rating.level, rating.subdivision)}. ${problems}`,
  );
}
