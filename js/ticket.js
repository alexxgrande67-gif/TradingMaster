// Расчёт позиции для формы «Торговать». Чистые функции, без обращений к странице и к Bybit.
// Правила те же, что в терминале: размер позиции определяется убытком в $ при выбранной цене
// стоп-лосса (размер = риск ÷ расстояние от входа до стопа); плечо и тип маржи размер не меняют,
// они определяют, сколько маржи блокируется.

/** Число знаков после запятой по шагу ("0.0100" → 2). */
export function decimalsOf(step) {
  const text = String(step);
  if (!text.includes(".")) return 0;
  return (text.replace(/0+$/, "").split(".")[1] || "").length;
}

/** Число из введённого текста: пробелы убираются, запятая считается точкой. Пусто → NaN. */
export function parseNum(text) {
  if (typeof text === "number") return text;
  const clean = String(text ?? "").replace(/\s+/g, "").replace(",", ".");
  if (clean === "" || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(clean)) return Number.NaN;
  return Number(clean);
}

const EPS = 1e-9;

/** Округление до шага: `round`, `floor` или `ceil`. */
export function snap(value, step, mode = "round") {
  if (!Number.isFinite(value) || !(step > 0)) return Number.NaN;
  const ratio = value / step;
  const rounded = mode === "floor" ? Math.floor(ratio + EPS)
    : mode === "ceil" ? Math.ceil(ratio - EPS) : Math.round(ratio);
  return Number((rounded * step).toFixed(decimalsOf(step) + 2));
}

export function format(value, step) {
  if (!Number.isFinite(value)) return "";
  return value.toFixed(decimalsOf(step));
}

/** Стартовые уровни, как в терминале: стоп 1% и тейк 2% от цены входа (риск к прибыли 1:2). */
export function seedLevels(side, entry, tick) {
  const d = side === "long" ? 1 : -1;
  const gap = entry * 0.01;
  return {
    sl: snap(entry - d * gap, tick),
    tp: snap(entry + d * gap * 2, tick),
  };
}

/** Доля поддерживающей маржи для оценки цены ликвидации (приблизительная). */
export const MAINTENANCE_RATE = 0.005;

/**
 * @param {{side:"long"|"short", entry:number, sl:number, tp:number, risk:number,
 *   leverage:number, marginMode:"cross"|"isolated",
 *   rules:{tick:number, qtyStep:number, minQty:number, minLeverage:number, maxLeverage:number}}} t
 */
export function compute(t) {
  const { side, entry, sl, tp, risk, leverage, marginMode, rules } = t;
  const d = side === "long" ? 1 : -1;
  const issues = [];
  const out = {
    qty: Number.NaN, notional: Number.NaN, margin: Number.NaN, liq: null, riskActual: Number.NaN,
    profit: Number.NaN, rr: Number.NaN, issues, ready: false,
  };

  if (!(entry > 0)) {
    issues.push("Нет цены входа");
    return out;
  }
  if (!(risk > 0)) issues.push("Укажите убыток по стоп-лоссу в $");
  if (!(sl > 0)) issues.push("Укажите цену стоп-лосса");
  else if (d * (entry - sl) <= 0) {
    issues.push(side === "long" ? "Стоп-лосс должен быть ниже цены входа" : "Стоп-лосс должен быть выше цены входа");
  }
  if (Number.isFinite(tp) && tp > 0 && d * (tp - entry) <= 0) {
    issues.push(side === "long" ? "Тейк-профит должен быть выше цены входа" : "Тейк-профит должен быть ниже цены входа");
  }
  const levOk = leverage >= rules.minLeverage && leverage <= rules.maxLeverage;
  if (!levOk) issues.push(`Плечо должно быть от ${rules.minLeverage} до ${rules.maxLeverage}`);

  const gap = Math.abs(entry - sl);
  if (risk > 0 && sl > 0 && d * (entry - sl) > 0) {
    const qty = snap(risk / gap, rules.qtyStep, "floor");
    out.qty = qty;
    if (!(qty >= rules.minQty)) {
      const need = snap((rules.minQty * gap), 0.01, "ceil");
      issues.push(`Размер меньше минимального (${rules.minQty}). Нужен убыток не меньше ${need} $ или стоп ближе`);
    } else {
      out.notional = qty * entry;
      out.riskActual = qty * gap;
      if (levOk) out.margin = out.notional / leverage;
      if (Number.isFinite(tp) && tp > 0 && d * (tp - entry) > 0) {
        out.profit = qty * Math.abs(tp - entry);
        out.rr = Math.abs(tp - entry) / gap;
      }
    }
  }

  if (marginMode === "isolated" && levOk) {
    out.liq = entry * (1 - d * (1 / leverage - MAINTENANCE_RATE));
    if (sl > 0 && d * (entry - sl) > 0 && d * (sl - out.liq) <= 0) {
      issues.push(`Стоп-лосс за ценой ликвидации (≈${format(out.liq, rules.tick)})`);
    }
  }

  out.ready = issues.length === 0 && out.qty >= rules.minQty;
  return out;
}

/** Цена тейк-профита по прибыли в $ при данном размере позиции. */
export function priceForProfit(side, entry, qty, profit, tick) {
  if (!(qty > 0) || !(profit > 0)) return Number.NaN;
  const d = side === "long" ? 1 : -1;
  return snap(entry + d * (profit / qty), tick);
}
