// Trading Master для iPhone. Этап 1: графики Bybit, поиск, избранное, недавние, ключи с паролем.

import { store } from "./store.js";
import * as vault from "./vault.js";
import * as bybit from "./bybit.js";
import { ChartView } from "./chart.js";
import { Indicators } from "./indicators.js";
import { h, fill, formatPrice } from "./dom.js";
import { search, kindLabel } from "./search.js";
import * as theme from "./theme.js";
import { createTrade } from "./trade.js";

const { INTERVALS } = bybit;
const $ = (id) => document.getElementById(id);
const RECENTS_LIMIT = 10;
const SEARCH_LIMIT = 50;
const DEFAULT_INTERVAL = "60";

// MARK: Состояние

const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);

const state = {
  instruments: [],
  byId: new Map(),
  instrumentsState: "loading", // loading | ready | error
  instrumentsError: "",
  favorites: strings(store.get("favorites", [])),
  recents: strings(store.get("recents", [])).slice(0, RECENTS_LIMIT),
  current: null, // рынок открытого графика
  interval: INTERVALS.find((i) => i.code === store.get("interval", DEFAULT_INTERVAL)) ||
    INTERVALS.find((i) => i.code === DEFAULT_INTERVAL),
  view: "home",
  navigated: false,
  keyInfo: null, // результат последней проверки прав ключа
  chart: null,
  trade: null,
};

function saveLists() {
  store.set("favorites", state.favorites);
  store.set("recents", state.recents);
}

// MARK: Рынки

async function loadMarkets({ force = false } = {}) {
  state.instrumentsState = "loading";
  renderHome();
  try {
    const list = await bybit.loadInstruments({ force });
    state.instruments = list;
    state.byId = new Map(list.map((inst) => [inst.id, inst]));
    state.instrumentsState = "ready";
  } catch (error) {
    state.instrumentsState = "error";
    state.instrumentsError = error.message || "Не удалось загрузить список рынков";
  }
  renderHome();
  if (state.trade) state.trade.refresh();
}

// MARK: Разделы

function showView(name) {
  state.view = name;
  for (const view of ["home", "chart", "trade", "settings"]) {
    $(`view-${view}`).hidden = view !== name;
  }
  const tabName = name === "home" || name === "chart" ? "charts" : name;
  for (const tab of document.querySelectorAll(".tab")) {
    if (tab.dataset.view === tabName) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (name === "trade") state.trade.show();
  else state.trade.hide();
  if (name === "home") renderHome();
  if (name === "settings") renderSettings();
}

function onTab(name) {
  state.navigated = true;
  if (name === "charts") showView(state.current ? "chart" : "home");
  else showView(name);
}

// MARK: Главная

function marketItem(inst) {
  return h("button", { class: "item", type: "button", onclick: () => openChart(inst.id) },
    h("span", { class: "i-name", text: inst.id }),
    h("span", { class: "i-kind", text: `${inst.base}/${inst.quote} · ${kindLabel(inst)}` }));
}

function renderHome() {
  const body = $("home-body");
  const query = $("search").value;
  const back = $("back-chart");
  const inst = state.current && state.byId.get(state.current);
  back.hidden = !inst;
  if (inst) back.textContent = `‹ ${inst.id}`;

  if (state.instrumentsState === "loading" && !state.instruments.length) {
    fill(body, h("div", { class: "empty", text: "Загружаю список рынков Bybit…" }));
    return;
  }
  if (state.instrumentsState === "error" && !state.instruments.length) {
    fill(body, h("div", { class: "empty" },
      h("div", { class: "bad", text: state.instrumentsError }),
      h("button", { class: "btn", type: "button", onclick: () => loadMarkets({ force: true }), text: "Повторить" })));
    return;
  }

  if (query.trim()) {
    const found = search(state.instruments, query);
    fill(body, found.length
      ? h("div", { class: "list" }, found.map(marketItem))
      : h("div", { class: "empty", text: "Ничего не найдено" }));
    return;
  }

  const favorites = state.favorites.map((id) => state.byId.get(id)).filter(Boolean);
  const recents = state.recents.map((id) => state.byId.get(id)).filter(Boolean);
  const sections = [];

  sections.push(h("div", { class: "section-title", text: "Избранное" }));
  sections.push(favorites.length
    ? h("div", { class: "tiles" }, favorites.map((inst) =>
      h("div", { class: "tile-wrap" }, tile(inst))))
    : h("div", { class: "empty", text: "Добавьте рынок звёздочкой на графике. Он появится здесь." }));

  sections.push(h("div", { class: "section-title", text: "Недавние" }));
  sections.push(recents.length
    ? h("div", { class: "list" }, recents.map(marketItem))
    : h("div", { class: "empty", text: "Открытые графики появятся здесь." }));

  fill(body, sections);
}

function tile(inst) {
  const card = h("div", { class: "tile", role: "button", tabindex: "0",
    onclick: () => openChart(inst.id),
    onkeydown: (event) => { if (event.key === "Enter") openChart(inst.id); } },
  h("div", { class: "t-name", text: inst.id }),
  h("div", { class: "t-kind", text: kindLabel(inst) }),
  h("button", { class: "t-star", type: "button", "aria-label": "Убрать из избранного",
    onclick: (event) => { event.stopPropagation(); toggleFavorite(inst.id); }, text: "★" }));
  return card;
}

function toggleFavorite(id) {
  const index = state.favorites.indexOf(id);
  if (index >= 0) state.favorites.splice(index, 1);
  else state.favorites.unshift(id);
  saveLists();
  renderStar();
  if (state.view === "home") renderHome();
}

// MARK: График

const feedClass = { live: "live", connecting: "connecting", offline: "offline" };

function ensureChart() {
  if (state.chart) return state.chart;
  state.chart = new ChartView($("chart"), {
    onStatus: (status) => {
      const note = $("chart-note");
      if (status.kind === "feed") {
        $("feed-dot").className = `feed-dot ${feedClass[status.state] || ""}`;
        return;
      }
      if (status.kind === "ok") {
        note.hidden = true;
      } else if (status.kind === "loading") {
        fill(note, h("div", { text: "Загрузка…" }));
        note.hidden = false;
      } else if (status.kind === "notice") {
        fill(note, h("div", { class: "warn", text: status.message }));
        note.hidden = false;
        setTimeout(() => { note.hidden = true; }, 4000);
      } else {
        fill(note,
          h("div", { class: "bad", text: status.message }),
          h("button", { class: "btn", type: "button", text: "Повторить", onclick: () => state.chart.reload() }));
        note.hidden = false;
      }
    },
    onTicker: ({ last, change, decimals }) => {
      $("price").textContent = formatPrice(last, decimals ?? 2);
      const el = $("change");
      if (Number.isFinite(change)) {
        el.textContent = `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`;
        el.className = `change ${change >= 0 ? "up" : "down"}`;
      } else {
        el.textContent = "";
        el.className = "change";
      }
    },
    onLegend: (bar) => {
      const legend = $("legend");
      if (!bar || !state.current) {
        legend.textContent = "";
        return;
      }
      const inst = state.byId.get(state.current);
      const dec = inst ? decimalsFor(inst) : 2;
      const dir = bar.close >= bar.open ? "up" : "down";
      const part = (name, value) => [`${name} `, h("b", { class: dir, text: formatPrice(value, dec) }), "  "];
      fill(legend, part("O", bar.open), part("H", bar.high), part("L", bar.low), part("C", bar.close));
    },
  });
  if (state.ind) state.ind.bind();
  return state.chart;
}

const decimalsFor = (inst) => {
  const text = String(inst.tick);
  return text.includes(".") ? (text.replace(/0+$/, "").split(".")[1] || "").length : 0;
};

function renderStar() {
  const on = state.current && state.favorites.includes(state.current);
  const star = $("star-btn");
  star.textContent = on ? "★" : "☆";
  star.classList.toggle("on", Boolean(on));
  star.setAttribute("aria-label", on ? "Убрать из избранного" : "В избранное");
}

function renderIntervals() {
  fill($("intervals"), INTERVALS.map((item) =>
    h("button", {
      class: "chip", type: "button", role: "tab", text: item.label,
      "aria-selected": item.code === state.interval.code ? "true" : "false",
      onclick: () => setInterval_(item),
    })));
}

function setInterval_(item) {
  state.interval = item;
  store.set("interval", item.code);
  renderIntervals();
  const inst = state.current && state.byId.get(state.current);
  if (inst) ensureChart().open(inst, item);
}

function openChart(id, { restore = false } = {}) {
  const inst = state.byId.get(id);
  if (!inst) return;
  if (!restore) state.navigated = true;
  state.current = id;
  state.recents = [id, ...state.recents.filter((r) => r !== id)].slice(0, RECENTS_LIMIT);
  saveLists();
  store.set("last", { id, interval: state.interval.code });

  $("search").value = "";
  $("search").blur();
  $("legend").textContent = "";
  fill($("symbol-btn"), inst.id, " ", h("small", { text: kindLabel(inst) }));
  renderStar();
  renderIntervals();
  showView("chart");
  ensureChart().open(inst, state.interval);
}

// MARK: Настройки

const accessText = (info) => {
  if (info.readOnly) return "только чтение";
  return "чтение и торговля";
};

function keyStatus() {
  if (vault.isUnlocked()) return vault.hasSaved() ? "разблокирован (сохранён зашифрованным)" : "в памяти, на диск не записан";
  if (vault.hasSaved()) return "сохранён, зашифрован паролем";
  return "не добавлен";
}

function keyCard() {
  const buttons = [];
  if (!vault.hasSaved() && !vault.isUnlocked()) {
    buttons.push(h("button", { class: "btn primary", type: "button", text: "Добавить ключ", onclick: openKeyDialog }));
  } else {
    if (!vault.isUnlocked()) {
      buttons.push(h("button", { class: "btn primary", type: "button", text: "Разблокировать", onclick: openUnlock }));
    } else {
      buttons.push(h("button", { class: "btn", type: "button", text: "Проверить права", onclick: checkKey }));
      if (vault.hasSaved()) {
        buttons.push(h("button", { class: "btn", type: "button", text: "Заблокировать",
          onclick: () => { vault.lock(); state.keyInfo = null; renderSettings(); } }));
      }
    }
    buttons.push(h("button", { class: "btn danger", type: "button", text: "Удалить ключ", onclick: removeKey }));
  }

  const rows = [h("div", { class: "kv" }, h("span", { text: "Состояние" }), h("span", { text: keyStatus() }))];
  const info = state.keyInfo;
  if (info && vault.isUnlocked()) {
    rows.push(h("div", { class: "kv" }, h("span", { text: "Доступ" }), h("span", { text: accessText(info) })));
    rows.push(h("div", { class: "kv" }, h("span", { text: "Вывод средств" }),
      h("span", { class: info.canWithdraw ? "bad" : "ok", text: info.canWithdraw ? "РАЗРЕШЁН" : "запрещён" })));
    rows.push(h("div", { class: "kv" }, h("span", { text: "Привязка к IP" }),
      h("span", { class: info.ips.length ? "ok" : "warn", text: info.ips.length ? info.ips.join(", ") : "нет" })));
    if (info.expiresAt) {
      rows.push(h("div", { class: "kv" }, h("span", { text: "Действует до" }), h("span", { text: info.expiresAt })));
    }
    if (info.canWithdraw) {
      rows.push(h("p", { class: "bad", text: "У ключа есть право вывода средств. Создайте на Bybit новый ключ без него и удалите этот." }));
    }
  }
  if (state.keyMessage) rows.push(h("p", { class: state.keyMessage.kind, text: state.keyMessage.text }));

  return h("div", { class: "card" },
    h("h3", { text: "Ключ Bybit" }),
    h("p", { text: "Нужен для счёта и торговли (следующие этапы). Для графиков не требуется." }),
    ...rows,
    h("div", { class: "buttons" }, buttons));
}

function themeCard() {
  const current = theme.current();
  return h("div", { class: "card" },
    h("h3", { text: "Тема" }),
    h("div", { class: "seg" }, theme.THEMES.map((item) =>
      h("button", {
        type: "button", text: item.label, "aria-pressed": String(item.id === current),
        onclick: () => { theme.set(item.id); renderSettings(); },
      }))));
}

function renderSettings() {
  const hostSelect = h("select", { id: "host-select", "aria-label": "Сервер Bybit",
    onchange: (event) => {
      bybit.setHost(event.target.value);
      store.remove("instruments");
      loadMarkets({ force: true });
      if (state.current) {
        const inst = state.byId.get(state.current);
        if (inst) ensureChart().open(inst, state.interval);
      }
    } },
  Object.keys(bybit.HOSTS).map((name) =>
    h("option", { value: name, text: name, selected: name === bybit.host() })));

  fill($("settings-body"),
    keyCard(),
    themeCard(),
    h("div", { class: "card" },
      h("h3", { text: "Сервер Bybit" }),
      h("p", { text: "Если основной адрес недоступен в вашей сети, выберите запасной." }),
      hostSelect),
    h("div", { class: "card" },
      h("h3", { text: "Приложение" }),
      h("div", { class: "kv" }, h("span", { text: "Версия" }), h("span", { text: globalThis.TM_BUILD || "?" })),
      h("div", { class: "buttons" },
        h("button", { class: "btn", type: "button", text: "Обновить приложение", onclick: updateApp }),
        h("button", { class: "btn danger", type: "button", text: "Удалить все данные", onclick: wipeAll }))),
    h("div", { class: "card" },
      h("h3", { text: "О программе" }),
      h("p", {},
        "Графики: ",
        h("a", { href: "https://www.tradingview.com/", target: "_blank", rel: "noopener noreferrer",
          text: "TradingView Lightweight Charts™" }),
        " (Apache License 2.0). Данные: Bybit."),
      h("p", { text: "Приложение работает прямо с телефона, своего сервера нет. Ключи шифруются в браузере и не передаются никому, кроме Bybit." })));
}

async function updateApp() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.update();
  } catch {
    /* без сети обновить нельзя, перезагрузка покажет текущую версию */
  }
  location.reload();
}

async function wipeAll() {
  if (!confirm("Удалить ключ, избранное, недавние и настройки с этого телефона?")) return;
  vault.forget();
  store.clearAll();
  try {
    const names = await caches.keys();
    await Promise.all(names.map((n) => caches.delete(n)));
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.unregister();
  } catch {
    /* не критично */
  }
  location.reload();
}

function removeKey() {
  if (!confirm("Удалить ключ Bybit с этого телефона? На Bybit он останется, его можно отозвать в настройках биржи.")) return;
  vault.forget();
  state.keyInfo = null;
  state.keyMessage = null;
  renderSettings();
}

async function checkKey() {
  const creds = vault.credentials();
  if (!creds) return;
  state.keyMessage = { kind: "warn", text: "Проверяю…" };
  renderSettings();
  try {
    state.keyInfo = await bybit.inspectKey(creds);
    state.keyMessage = null;
  } catch (error) {
    state.keyInfo = null;
    state.keyMessage = { kind: "bad", text: error.message || "Не удалось проверить ключ" };
  }
  renderSettings();
}

// MARK: Диалоги ключа

function clearKeyDialog() {
  for (const id of ["key-api", "key-secret", "key-pass", "key-pass2"]) $(id).value = "";
  $("key-msg").textContent = "";
  $("key-msg").className = "msg";
  $("key-save").disabled = false;
}

function openKeyDialog() {
  clearKeyDialog();
  syncKeyMode();
  $("dlg-key").showModal();
}

function syncKeyMode() {
  const mode = document.querySelector("input[name=key-mode]:checked").value;
  $("key-pass-fields").hidden = mode !== "remember";
}

function keyMessage(text, kind = "") {
  const el = $("key-msg");
  el.textContent = text;
  el.className = `msg ${kind}`.trim();
}

async function submitKey(event) {
  event.preventDefault();
  const key = $("key-api").value.trim();
  const secret = $("key-secret").value.trim();
  const mode = document.querySelector("input[name=key-mode]:checked").value;
  const pass = $("key-pass").value;
  if (!key || !secret) return keyMessage("Введите API key и API secret");
  if (!window.isSecureContext || !window.crypto || !crypto.subtle) {
    return keyMessage("Шифрование недоступно: откройте приложение по https");
  }
  if (mode === "remember") {
    if (pass.length < vault.MIN_PASSWORD) return keyMessage(`Пароль не короче ${vault.MIN_PASSWORD} символов`);
    if (pass !== $("key-pass2").value) return keyMessage("Пароли не совпадают");
  }

  $("key-save").disabled = true;
  keyMessage("Проверяю ключ на Bybit…", "warn");
  let info;
  try {
    info = await bybit.inspectKey({ key, secret });
  } catch (error) {
    $("key-save").disabled = false;
    return keyMessage(error.message || "Не удалось проверить ключ");
  }
  if (info.canWithdraw) {
    $("key-save").disabled = false;
    return keyMessage("У ключа есть право вывода средств. Такой ключ не сохраняется: создайте ключ без этого права.");
  }
  try {
    if (mode === "remember") await vault.save(pass, { key, secret });
    else vault.holdInMemory({ key, secret });
  } catch (error) {
    $("key-save").disabled = false;
    return keyMessage(error.message || "Не удалось сохранить ключ");
  }
  state.keyInfo = info;
  state.keyMessage = null;
  $("dlg-key").close();
  renderSettings();
  return undefined;
}

function openUnlock() {
  $("unlock-pass").value = "";
  $("unlock-msg").textContent = "";
  $("dlg-unlock").showModal();
  $("unlock-pass").focus();
}

async function submitUnlock(event) {
  event.preventDefault();
  const pass = $("unlock-pass").value;
  if (!pass) return;
  $("unlock-ok").disabled = true;
  $("unlock-msg").textContent = "";
  try {
    await vault.unlock(pass);
    $("dlg-unlock").close();
    state.keyMessage = null;
    renderSettings();
  } catch (error) {
    $("unlock-msg").textContent = error.message;
  } finally {
    $("unlock-ok").disabled = false;
  }
}

// MARK: Запуск

function wire() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => onTab(tab.dataset.view));
  }
  $("search").addEventListener("input", renderHome);
  $("search").addEventListener("keydown", (event) => {
    if (event.key === "Enter") event.target.blur();
  });
  $("back-chart").addEventListener("click", () => showView("chart"));
  $("symbol-btn").addEventListener("click", () => {
    showView("home");
    $("search").focus();
    $("search").select();
  });
  $("star-btn").addEventListener("click", () => state.current && toggleFavorite(state.current));
  $("ind-btn").addEventListener("click", () => state.ind && state.ind.openList());
  $("ind-refresh").addEventListener("click", () => state.ind && state.ind.openList());
  $("ind-close").addEventListener("click", () => $("dlg-ind").close());
  $("auto-btn").addEventListener("click", () => state.chart && state.chart.autoscale());
  for (const radio of document.querySelectorAll("input[name=key-mode]")) {
    radio.addEventListener("change", syncKeyMode);
  }
  $("key-form").addEventListener("submit", submitKey);
  $("key-cancel").addEventListener("click", () => $("dlg-key").close());
  $("dlg-key").addEventListener("close", clearKeyDialog);
  $("unlock-form").addEventListener("submit", submitUnlock);
  $("unlock-cancel").addEventListener("click", () => $("dlg-unlock").close());
  $("dlg-unlock").addEventListener("close", () => { $("unlock-pass").value = ""; });
}

function registerWorker() {
  if (!("serviceWorker" in navigator)) return;
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  if (location.protocol !== "https:" && !local) return;
  navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {
    /* без service worker приложение работает, только не запускается офлайн */
  });
}

async function start() {
  theme.apply();
  window.addEventListener("tm-theme", () => { if (state.view === "settings") renderSettings(); });
  state.trade = createTrade({
    root: $("trade-body"),
    getList: () => state.instruments,
    getById: (id) => state.byId.get(id),
    getCurrentId: () => state.current,
  });
  state.ind = new Indicators({
    chart: () => state.chart,
    legend: $("ind-legend"),
    panes: $("panes"),
    listDialog: $("dlg-ind"),
    settingsDialog: $("dlg-ind-set"),
  });
  wire();
  renderIntervals();
  showView("home");
  registerWorker();
  await loadMarkets();
  // Возвращаем последний график, если пользователь ещё никуда не успел зайти.
  const last = store.get("last", null);
  if (!state.navigated && last && typeof last.id === "string" && state.byId.has(last.id)) {
    const interval = INTERVALS.find((i) => i.code === last.interval);
    if (interval) state.interval = interval;
    openChart(last.id, { restore: true });
  }
}

start();
