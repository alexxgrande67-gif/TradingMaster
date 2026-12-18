// Раздел «Торговать»: форма открытия позиции и расчёт по правилам терминала.
// Отправка ордера пока выключена: она подключается после «Моего счёта» (этап 2).

import { store } from "./store.js";
import * as bybit from "./bybit.js";
import { h, fill } from "./dom.js";
import { search, kindLabel } from "./search.js";
import {
  compute, seedLevels, snap, parseNum, format, priceForProfit, decimalsOf,
} from "./ticket.js";

const SENDING_ENABLED = false;
const DEFAULT_RISK = "10";
const DEFAULT_LEVERAGE = 10;
const DEFAULT_COIN = "BTCUSDT.P";

const num = (text) => parseNum(text);
const money = (value) => (Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }) : "—");

export function createTrade({ root, getList, getById, getCurrentId }) {
  const saved = store.get("ticket", {});
  const state = {
    id: typeof saved.id === "string" ? saved.id : null,
    side: saved.side === "short" ? "short" : "long",
    type: saved.type === "limit" ? "limit" : "market",
    mode: saved.mode === "isolated" ? "isolated" : "cross",
    leverage: Number.isFinite(saved.leverage) ? saved.leverage : DEFAULT_LEVERAGE,
    risk: typeof saved.risk === "string" && saved.risk ? saved.risk : DEFAULT_RISK,
    limit: "",
    sl: "",
    tp: "",
    last: Number.NaN,
    needSeed: true,
  };
  let feed = null;
  let shown = false;
  let result = null;
  const el = {};

  const persist = () => store.set("ticket", {
    id: state.id, side: state.side, type: state.type, mode: state.mode,
    leverage: state.leverage, risk: state.risk,
  });

  const inst = () => (state.id ? getById(state.id) : null);

  const rules = () => {
    const i = inst();
    if (!i) return null;
    return {
      tick: Number(i.tick) || 0.01,
      qtyStep: Number(i.qtyStep) || 0.001,
      minQty: Number(i.minQty) || 0.001,
      minLeverage: Number(i.minLeverage) || 1,
      maxLeverage: Number(i.maxLeverage) || 1,
    };
  };

  const entry = () => {
    if (state.type === "limit") return num(state.limit);
    return state.last;
  };

  // MARK: Рынок

  function closeFeed() {
    if (feed) feed.close();
    feed = null;
  }

  function openFeed() {
    closeFeed();
    const i = inst();
    if (!i || !shown) return;
    feed = bybit.openFeed({
      category: i.category,
      topics: [`tickers.${i.symbol}`],
      onMessage: (message) => {
        const price = Number(message.data && message.data.lastPrice);
        if (Number.isFinite(price)) {
          state.last = price;
          onPrice();
        }
      },
      onState: () => {},
      onResume: () => {},
    });
  }

  function setCoin(id) {
    const i = getById(id);
    if (!i || i.category !== "linear") return;
    state.id = id;
    state.last = Number.NaN;
    state.limit = "";
    state.sl = "";
    state.tp = "";
    state.needSeed = true;
    const r = rules();
    state.leverage = Math.min(Math.max(state.leverage, r.minLeverage), r.maxLeverage);
    persist();
    renderStatic();
    openFeed();
  }

  /** Новая цена: первая цена заполняет стартовые уровни, дальше уровни меняет только пользователь. */
  function onPrice() {
    const r = rules();
    if (!r) return;
    if (state.needSeed && Number.isFinite(state.last)) {
      const entryPrice = state.type === "limit" && num(state.limit) > 0 ? num(state.limit) : state.last;
      if (state.type === "limit" && !(num(state.limit) > 0)) state.limit = format(snap(state.last, r.tick), r.tick);
      const levels = seedLevels(state.side, entryPrice, r.tick);
      state.sl = format(levels.sl, r.tick);
      state.tp = format(levels.tp, r.tick);
      state.needSeed = false;
    }
    update();
  }

  // MARK: Расчёт и показ

  function setIfIdle(input, value) {
    if (document.activeElement !== input) input.value = value;
  }

  function update() {
    const r = rules();
    const i = inst();
    if (!r || !i) return;
    const lastText = Number.isFinite(state.last) ? format(state.last, r.tick) : "…";
    el.price.textContent = lastText;

    const sl = num(state.sl);
    const tp = num(state.tp);
    result = compute({
      side: state.side, entry: entry(), sl, tp, risk: num(state.risk),
      leverage: state.leverage, marginMode: state.mode, rules: r,
    });

    setIfIdle(el.sl, state.sl);
    setIfIdle(el.risk, state.risk);
    setIfIdle(el.tp, state.tp);
    setIfIdle(el.limit, state.limit);
    setIfIdle(el.tpUsd, Number.isFinite(result.profit) ? result.profit.toFixed(2) : "");
    setIfIdle(el.lev, String(state.leverage));
    el.slider.value = String(state.leverage);

    const qtyText = Number.isFinite(result.qty) && result.qty >= r.minQty
      ? `${format(result.qty, r.qtyStep)} ${i.base}` : "—";
    fill(el.facts,
      fact("Размер", qtyText),
      fact("Объём позиции", Number.isFinite(result.notional) ? `${money(result.notional)} ${i.quote}` : "—"),
      fact("Маржа", Number.isFinite(result.margin) ? `${money(result.margin)} ${i.quote}` : "—"),
      fact("Убыток по SL", Number.isFinite(result.riskActual) ? `${money(result.riskActual)} ${i.quote}` : "—"),
      fact("Прибыль по TP", Number.isFinite(result.profit) ? `${money(result.profit)} ${i.quote}` : "—"),
      fact("Риск / прибыль", Number.isFinite(result.rr) ? `1 : ${result.rr.toFixed(2)}` : "—"),
      fact(state.mode === "isolated" ? "Ликвидация ≈" : "Ликвидация",
        result.liq ? format(result.liq, r.tick) : "зависит от баланса"));

    fill(el.issues, ...result.issues.map((text) => h("li", { text })));
    el.act.disabled = !result.ready;
  }

  const fact = (name, value) =>
    h("div", { class: "kv" }, h("span", { text: name }), h("span", { text: value }));

  // MARK: Построение формы

  function toggle(group, pressed) {
    for (const button of group.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.v === pressed));
    }
  }

  function segment(items, current, onPick, extraClass = "") {
    const group = h("div", { class: `seg ${extraClass}` });
    for (const item of items) {
      group.append(h("button", {
        type: "button", class: item.cls || "", "data-v": item.v, "aria-pressed": String(item.v === current),
        text: item.label,
        onclick: () => { onPick(item.v); toggle(group, item.v); },
      }));
    }
    return group;
  }

  function textInput(id, onInput, attrs = {}) {
    return h("input", {
      id, type: "text", inputmode: "decimal", autocomplete: "off", autocapitalize: "off",
      autocorrect: "off", spellcheck: "false", oninput: (event) => onInput(event.target.value), ...attrs,
    });
  }

  const field = (label, control) =>
    h("div", { class: "field" }, h("label", { text: label }), control);

  function setLeverage(value) {
    const r = rules();
    if (!r || !Number.isFinite(value)) return;
    state.leverage = Math.min(Math.max(Math.round(value), r.minLeverage), r.maxLeverage);
    el.lev.value = String(state.leverage); // введённое число возвращается к допустимому сразу
    persist();
    update();
  }

  function build() {
    el.coin = h("button", { class: "coin-btn", type: "button", onclick: openCoinDialog });
    el.price = h("b", { text: "…" });
    el.priceBox = h("div", { class: "live-price" }, h("span", { text: "Последняя цена" }), el.price);

    el.sideSeg = segment([
      { v: "long", label: "Лонг", cls: "long" }, { v: "short", label: "Шорт", cls: "short" },
    ], state.side, (value) => {
      state.side = value;
      state.needSeed = true;
      state.sl = "";
      state.tp = "";
      persist();
      onPrice();
      renderAction();
    });
    el.typeSeg = segment([
      { v: "market", label: "Рыночный" }, { v: "limit", label: "Лимитный" },
    ], state.type, (value) => {
      state.type = value;
      state.limit = "";
      state.needSeed = true;
      persist();
      el.limitField.hidden = value !== "limit";
      onPrice();
    });
    el.modeSeg = segment([
      { v: "cross", label: "Кросс" }, { v: "isolated", label: "Изолированная" },
    ], state.mode, (value) => { state.mode = value; persist(); update(); });

    el.limit = textInput("t-limit", (v) => { state.limit = v; update(); });
    el.limitField = field("Цена лимитного ордера", el.limit);
    el.limitField.hidden = state.type !== "limit";

    el.lev = h("input", {
      id: "t-lev", type: "text", inputmode: "numeric", autocomplete: "off",
      onchange: (event) => setLeverage(num(event.target.value)),
    });
    el.slider = h("input", {
      type: "range", min: "1", max: "100", step: "1", "aria-label": "Плечо",
      oninput: (event) => setLeverage(Number(event.target.value)),
    });
    el.levBox = h("div", {},
      h("div", { class: "lev" },
        h("button", { type: "button", text: "−", "aria-label": "Меньше", onclick: () => setLeverage(state.leverage - 1) }),
        el.lev,
        h("button", { type: "button", text: "+", "aria-label": "Больше", onclick: () => setLeverage(state.leverage + 1) })),
      el.slider);

    el.sl = textInput("t-sl", (v) => { state.sl = v; update(); });
    el.risk = textInput("t-risk", (v) => { state.risk = v; persist(); update(); });
    el.tp = textInput("t-tp", (v) => { state.tp = v; update(); });
    el.tpUsd = textInput("t-tpusd", (v) => {
      const profit = num(v);
      const r = rules();
      if (!result || !r || !(result.qty >= r.minQty)) return;
      const price = priceForProfit(state.side, entry(), result.qty, profit, r.tick);
      state.tp = Number.isFinite(price) ? format(price, r.tick) : "";
      update();
    });

    el.facts = h("div", { class: "facts" });
    el.issues = h("ul", { class: "issues", "aria-live": "polite" });
    el.act = h("button", { class: "act long", type: "button", onclick: openConfirm });

    fill(root,
      h("div", { class: "field" }, h("label", { text: "Монета (бессрочные контракты)" }), el.coin),
      el.priceBox,
      field("Направление", el.sideSeg),
      field("Тип ордера", el.typeSeg),
      el.limitField,
      field("Тип маржи", el.modeSeg),
      field("Кредитное плечо", el.levBox),
      h("div", { class: "block" },
        h("h4", { text: "Стоп-лосс" }),
        h("div", { class: "pair" },
          h("div", {}, h("label", { class: "lbl", text: "Цена" }), el.sl),
          h("div", {}, h("label", { class: "lbl", text: "Убыток, $" }), el.risk))),
      h("div", { class: "block" },
        h("h4", { text: "Тейк-профит" }),
        h("div", { class: "pair" },
          h("div", {}, h("label", { class: "lbl", text: "Цена" }), el.tp),
          h("div", {}, h("label", { class: "lbl", text: "Прибыль, $" }), el.tpUsd))),
      h("div", { class: "block" }, h("h4", { text: "Расчёт" }), el.facts, el.issues),
      el.act,
      h("p", { class: "note", text: "Размер позиции считается по убытку в $ при выбранной цене стоп-лосса. Отправка ордеров включится после этапа «Мой счёт»." }));
    renderAction();
  }

  function renderAction() {
    const long = state.side === "long";
    el.act.className = `act ${long ? "long" : "short"}`;
    el.act.textContent = long ? "Купить" : "Продать";
  }

  /** Всё, что зависит от выбранной монеты. */
  function renderStatic() {
    const i = inst();
    const r = rules();
    fill(el.coin,
      h("span", { text: i ? i.id : "Выбрать" }),
      h("small", { text: i ? `${i.base}/${i.quote} · ${kindLabel(i)}` : "" }));
    if (r) {
      el.slider.min = String(r.minLeverage);
      el.slider.max = String(r.maxLeverage);
    }
    update();
  }

  // MARK: Диалоги

  function openCoinDialog() {
    const dialog = document.getElementById("dlg-coin");
    const input = document.getElementById("coin-search");
    const list = document.getElementById("coin-list");
    const perps = () => getList().filter((x) => x.category === "linear");
    const render = () => {
      const q = input.value;
      const found = q.trim() ? search(perps(), q) : perps().filter((x) => x.quote === "USDT").slice(0, 30);
      fill(list, found.length
        ? found.map((x) => h("button", { class: "item", type: "button", onclick: () => { dialog.close(); setCoin(x.id); } },
          h("span", { class: "i-name", text: x.id }),
          h("span", { class: "i-kind", text: `${x.base}/${x.quote}` })))
        : h("div", { class: "empty", text: "Ничего не найдено" }));
    };
    input.value = "";
    input.oninput = render;
    document.getElementById("coin-cancel").onclick = () => dialog.close();
    render();
    dialog.showModal();
  }

  function openConfirm() {
    if (!result || !result.ready) return;
    const r = rules();
    const i = inst();
    const long = state.side === "long";
    const tpOn = Number.isFinite(num(state.tp)) && num(state.tp) > 0;
    const rows = [
      ["Монета", i.id],
      ["Направление", long ? "Лонг (покупка)" : "Шорт (продажа)"],
      ["Тип ордера", state.type === "market" ? "Рыночный" : `Лимитный, ${format(entry(), r.tick)}`],
      ["Тип маржи", state.mode === "cross" ? "Кросс" : "Изолированная"],
      ["Кредитное плечо", `${state.leverage}x`],
      ["Размер", `${format(result.qty, r.qtyStep)} ${i.base}`],
      ["Объём позиции", `${money(result.notional)} ${i.quote}`],
      ["Маржа", `${money(result.margin)} ${i.quote}`],
      ["Стоп-лосс", `${format(num(state.sl), r.tick)} (−${money(result.riskActual)} $)`],
      ["Тейк-профит", tpOn ? `${format(num(state.tp), r.tick)} (+${money(result.profit)} $)` : "не задан"],
    ];
    fill(document.getElementById("confirm-body"),
      ...rows.map(([name, value]) => fact(name, value)));
    const note = document.getElementById("confirm-note");
    const send = document.getElementById("confirm-send");
    note.textContent = SENDING_ENABLED ? "" : "Отправка ордеров ещё не подключена: она появится после этапа «Мой счёт».";
    send.disabled = !SENDING_ENABLED;
    document.getElementById("confirm-cancel").onclick = () => document.getElementById("dlg-confirm").close();
    document.getElementById("dlg-confirm").showModal();
  }

  // MARK: Жизненный цикл

  build();

  const api = {
    /** Раздел открыт: выбрать монету (по умолчанию текущий график) и запустить цену. */
    show() {
      shown = true;
      if (!state.id || !getById(state.id) || getById(state.id).category !== "linear") {
        const current = getCurrentId();
        const currentInst = current && getById(current);
        const fallback = currentInst && currentInst.category === "linear" ? current : DEFAULT_COIN;
        if (getById(fallback)) {
          setCoin(fallback);
          return;
        }
      }
      renderStatic();
      openFeed();
    },
    hide() {
      shown = false;
      closeFeed();
    },
    /** Список рынков загрузился или обновился. */
    refresh() {
      if (shown) api.show();
    },
    /** Для проверок. */
    snapshot: () => ({ ...state, result }),
    decimalsOf,
  };
  return api;
}
