// Цвета Pine: внутри движка цвет — строка «rgba(r,g,b,a)» либо null (na).
// Прозрачность в Pine идёт от 0 (непрозрачный) до 100 (невидимый).

const HEX = {
  aqua: "#00BCD4", black: "#363A45", blue: "#2962FF", fuchsia: "#E040FB", gray: "#787B86", green: "#4CAF50",
  lime: "#00E676", maroon: "#880E4F", navy: "#311B92", olive: "#808000", orange: "#FF9800", purple: "#9C27B0",
  red: "#F23645", silver: "#B2B5BE", teal: "#00897B", white: "#FFFFFF", yellow: "#FFEB3B",
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function rgbaString(r, g, b, a) {
  const alpha = Math.round(clamp(a, 0, 1) * 1000) / 1000;
  return `rgba(${Math.round(clamp(r, 0, 255))},${Math.round(clamp(g, 0, 255))},${Math.round(clamp(b, 0, 255))},${alpha})`;
}

/** Любой цвет (#RRGGBB, #RRGGBBAA, rgba(...), rgb(...)) → [r,g,b,a] либо null. */
export function parseColor(value) {
  if (typeof value !== "string") return null;
  let m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(value.trim());
  if (m) {
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16), m[4] ? parseInt(m[4], 16) / 255 : 1];
  }
  m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(value.trim());
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  return null;
}

export const normalizeColor = (value) => {
  const c = parseColor(value);
  return c ? rgbaString(c[0], c[1], c[2], c[3]) : null;
};

export const NAMED = Object.fromEntries(Object.entries(HEX).map(([k, v]) => [k, normalizeColor(v)]));

/** color.new(цвет, прозрачность 0..100) */
export function withTransparency(color, transparency) {
  const c = parseColor(color);
  if (!c) return null;
  const t = Number.isFinite(transparency) ? clamp(transparency, 0, 100) : 0;
  return rgbaString(c[0], c[1], c[2], 1 - t / 100);
}

export function rgb(r, g, b, t) {
  if (![r, g, b].every(Number.isFinite)) return null;
  const tr = Number.isFinite(t) ? clamp(t, 0, 100) : 0;
  return rgbaString(r, g, b, 1 - tr / 100);
}

/** Для окна настроек: «rgba» → { hex: "#rrggbb", alpha: 0..1 } */
export function splitColor(value) {
  const c = parseColor(value) || [41, 98, 255, 1];
  const h = (x) => Math.round(clamp(x, 0, 255)).toString(16).padStart(2, "0");
  return { hex: `#${h(c[0])}${h(c[1])}${h(c[2])}`, alpha: c[3] };
}

export function joinColor(hex, alpha) {
  const c = parseColor(hex) || [41, 98, 255, 1];
  return rgbaString(c[0], c[1], c[2], alpha);
}
