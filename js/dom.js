// Построение интерфейса без innerHTML: любые данные (названия рынков, ответы Bybit) попадают
// на страницу только как текст, поэтому вставить в неё разметку или скрипт нельзя.

/**
 * h("button", { class: "chip", onclick: fn, "aria-label": "…" }, "текст", другойЭлемент)
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith("on") && typeof value === "function") {
      el.addEventListener(name.slice(2).toLowerCase(), value);
    } else if (name === "class") {
      el.className = value;
    } else if (name === "text") {
      el.textContent = value;
    } else if (value === true) {
      el.setAttribute(name, "");
    } else {
      el.setAttribute(name, String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Заменяет содержимое элемента. */
export function fill(el, ...children) {
  el.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

/** Число знаков после запятой по шагу цены ("0.0100" → 2). */
export function decimalsOf(step) {
  const text = String(step);
  if (!text.includes(".")) return 0;
  return text.replace(/0+$/, "").split(".")[1]?.length ?? 0;
}

export function formatPrice(value, decimals) {
  if (!Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}
