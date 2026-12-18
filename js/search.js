// Поиск рынков по тикеру и монете.

const LIMIT = 50;

/** Точные совпадения выше, бессрочные и USDT выше остальных. Точка-P в конце запроса игнорируется. */
export function search(list, text, limit = LIMIT) {
  const q = text.trim().toUpperCase().replace(/\.P$/, "");
  if (!q) return [];
  const scored = [];
  for (const inst of list) {
    let rank;
    if (inst.symbol === q || inst.base === q) rank = 0;
    else if (inst.base.startsWith(q)) rank = 1;
    else if (inst.symbol.startsWith(q)) rank = 2;
    else if (inst.symbol.includes(q)) rank = 3;
    else continue;
    scored.push({ inst, rank });
  }
  scored.sort((a, b) =>
    a.rank - b.rank ||
    (a.inst.quote === "USDT" ? 0 : 1) - (b.inst.quote === "USDT" ? 0 : 1) ||
    (a.inst.category === "linear" ? 0 : 1) - (b.inst.category === "linear" ? 0 : 1) ||
    a.inst.symbol.length - b.inst.symbol.length ||
    a.inst.symbol.localeCompare(b.inst.symbol));
  return scored.slice(0, limit).map((s) => s.inst);
}

export const kindLabel = (inst) => (inst.category === "linear" ? "Бессрочный" : "Спот");
