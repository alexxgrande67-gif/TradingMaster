// Индикаторы: список из папки indicators публичного репозитория GitHub, подключение к графику,
// видимость, настройки из input.* и отрисовка результата движка Pine.

import { h, fill } from "./dom.js";
import { store } from "./store.js";
import { loadKlines } from "./bybit.js";
import { compile, execute, coerceInput, SOURCES } from "./pine/interp.js";
import { DrawPrimitive } from "./pine/draw.js";
import { splitColor, joinColor } from "./pine/colors.js";

const SOURCE_CACHE_KEY = "ind.src";
const ACTIVE_KEY = "ind.active";
const REPO_KEY = "ind.repo";
const DEFAULT_PLOT_COLOR = "rgba(41,98,255,1)";
const TAIL_THROTTLE_MS = 4000;
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// ───────── GitHub ─────────

export function detectRepo() {
  const saved = store.get(REPO_KEY, "");
  if (typeof saved === "string" && /^[\w.-]+\/[\w.-]+$/.test(saved)) return saved;
  const m = /^([a-z0-9-]+)\.github\.io$/i.exec(location.hostname);
  if (!m) return "";
  const first = location.pathname.split("/").filter(Boolean)[0];
  const repo = first && !first.includes(".") ? first : `${m[1]}.github.io`;
  return `${m[1]}/${repo}`;
}

async function githubJson(url) {
  let response;
  try {
    response = await fetch(url, { headers: { Accept: "application/vnd.github+json" }, cache: "no-cache" });
  } catch {
    throw new Error("Нет связи с GitHub. Проверьте интернет.");
  }
  if (response.status === 404) throw new Error("not-found");
  if (response.status === 403 || response.status === 429) {
    throw new Error("GitHub временно ограничил число запросов. Подождите несколько минут и нажмите «Обновить список».");
  }
  if (!response.ok) throw new Error(`GitHub ответил ошибкой ${response.status}`);
  return response.json();
}

/** Список файлов *.pine из папки indicators репозитория owner/repo. */
export async function listIndicators(repo) {
  let items;
  try {
    items = await githubJson(`https://api.github.com/repos/${repo}/contents/indicators`);
  } catch (error) {
    if (error.message === "not-found") {
      throw new Error(`В репозитории ${repo} нет папки «indicators» (или репозиторий не публичный).`);
    }
    throw error;
  }
  if (!Array.isArray(items)) throw new Error("Папка indicators пуста или это не папка.");
  return items
    .filter((x) => x.type === "file" && /\.pine$/i.test(x.name))
    .map((x) => ({ name: x.name, path: x.path, sha: x.sha, url: x.download_url }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchSource(file) {
  let response;
  try {
    response = await fetch(file.url, { cache: "no-cache" });
  } catch {
    throw new Error("Не удалось скачать файл индикатора");
  }
  if (!response.ok) throw new Error(`Не удалось скачать ${file.name} (${response.status})`);
  return response.text();
}

// ───────── Менеджер ─────────

const titleOf = (item) => (item.compiled && (item.compiled.info.shortTitle || item.compiled.info.title)) || item.name.replace(/\.pine$/i, "");

export class Indicators {
  /**
   * @param {{chart: () => object|null, legend: HTMLElement, panes: HTMLElement, listDialog, settingsDialog}} ui
   */
  constructor(ui) {
    this.ui = ui;
    this.items = [];
    this.timer = null;
    this.lastTail = 0;
    this.htfCache = new Map();
    this.syncing = false;
    this.mainSyncBound = null;
    this.boundChart = null;
    this.catalog = null;
    window.addEventListener("tm-theme", () => this.recomputeAll());
    this.restore();
  }

  // MARK: Сохранение

  sources() { return store.get(SOURCE_CACHE_KEY, {}); }

  persist() {
    store.set(ACTIVE_KEY, this.items.map((i) => ({ path: i.path, name: i.name, visible: i.visible, settings: i.settings, sha: i.sha || "" })));
    const cache = this.sources();
    const keep = {};
    for (const item of this.items) keep[item.path] = { text: item.text, sha: item.sha || "" };
    for (const key of Object.keys(cache)) if (!keep[key] && this.items.some((i) => i.path === key)) keep[key] = cache[key];
    store.set(SOURCE_CACHE_KEY, keep);
  }

  restore() {
    const saved = store.get(ACTIVE_KEY, []);
    const cache = this.sources();
    for (const entry of Array.isArray(saved) ? saved : []) {
      const src = cache[entry.path];
      if (!src || typeof src.text !== "string") continue;
      this.items.push(this.makeItem(entry.path, entry.name || entry.path, src.text, src.sha, entry.settings, entry.visible !== false));
    }
    this.renderLegend();
  }

  makeItem(path, name, text, sha, settings = {}, visible = true) {
    const item = {
      id: `${path}`, path, name, text, sha, settings: settings && typeof settings === "object" ? { ...settings } : {},
      visible, compiled: null, error: null, result: null, token: 0,
      series: new Map(), priceLines: [], pane: null, prim: null, host: null,
    };
    this.compileItem(item);
    return item;
  }

  compileItem(item) {
    try {
      item.compiled = compile(item.text);
      item.error = item.compiled.warnings.length ? item.compiled.warnings.join("; ") : null;
      const known = new Set(item.compiled.inputs.map((i) => i.key));
      for (const key of Object.keys(item.settings)) if (!known.has(key)) delete item.settings[key];
    } catch (error) {
      item.compiled = null;
      item.error = error && error.message ? error.message : "Не удалось разобрать скрипт";
    }
  }

  has(path) { return this.items.some((i) => i.path === path); }

  // MARK: Список для окна

  async add(file) {
    if (this.has(file.path)) return;
    const text = await fetchSource(file);
    const item = this.makeItem(file.path, file.name, text, file.sha);
    this.items.push(item);
    this.persist();
    this.renderLegend();
    this.recompute(item);
  }

  remove(item) {
    this.teardown(item);
    this.items = this.items.filter((i) => i !== item);
    this.persist();
    this.renderLegend();
    this.syncBarColors();
  }

  toggle(item) {
    item.visible = !item.visible;
    this.persist();
    if (item.visible) this.recompute(item);
    else {
      item.token += 1;
      this.teardown(item);
      this.syncBarColors();
    }
    this.renderLegend();
  }

  /** Тихо обновляет подключённые индикаторы, если файл на GitHub изменился. */
  async refreshFromCatalog(files) {
    for (const item of this.items) {
      const file = files.find((f) => f.path === item.path);
      if (!file || file.sha === item.sha) continue;
      try {
        item.text = await fetchSource(file);
        item.sha = file.sha;
        this.compileItem(item);
        this.persist();
        this.renderLegend();
        if (item.visible) this.recompute(item);
      } catch {
        /* останется прежняя версия */
      }
    }
  }

  // MARK: Привязка к графику

  bind() {
    const chart = this.ui.chart();
    if (!chart || chart === this.boundChart) return;
    this.boundChart = chart;
    chart.onData((kind) => this.onData(kind));
    chart.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => this.syncFrom(chart.chart, range));
    if (chart.bars.length) this.recomputeAll();
  }

  onData(kind) {
    if (!this.items.length) return;
    if (kind === "clear") {
      for (const item of this.items) {
        item.token += 1;
        if (item.prim) item.prim.set(null);
        for (const entry of item.series.values()) entry.series.setData([]);
        if (item.pane) item.pane.base.setData([]);
      }
      return;
    }
    if (kind === "reset" || kind === "more") { this.recomputeAll(); return; }
    const now = Date.now();
    if (kind === "bar") { this.schedule(300); return; }
    if (now - this.lastTail >= TAIL_THROTTLE_MS) this.schedule(100);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.recomputeAll(), delay);
  }

  recomputeAll() {
    this.lastTail = Date.now();
    for (const item of this.items) if (item.visible) this.recompute(item);
  }

  syncFrom(source, range) {
    if (this.syncing || !range) return;
    this.syncing = true;
    try {
      const chart = this.ui.chart();
      const targets = [chart && chart.chart, ...this.items.map((i) => i.pane && i.pane.chart)].filter((c) => c && c !== source);
      for (const c of targets) c.timeScale().setVisibleLogicalRange(range);
    } finally {
      this.syncing = false;
    }
  }

  // MARK: Расчёт

  async loadHtf(item, chart) {
    const out = {};
    const inst = chart.instrument;
    for (const code of item.compiled.timeframes) {
      const key = `${inst.symbol}|${inst.category}|${code}`;
      const cached = this.htfCache.get(key);
      if (cached && Date.now() - cached.at < 5 * 60_000) { out[code] = cached.bars; continue; }
      const bars = await loadKlines(inst, code, { limit: 1000 });
      this.htfCache.set(key, { at: Date.now(), bars });
      out[code] = bars;
    }
    return out;
  }

  async recompute(item) {
    const chart = this.ui.chart();
    if (!chart || !item.visible || !item.compiled || !chart.bars.length || !chart.instrument) return;
    const token = (item.token += 1);
    const chartToken = chart.token;
    let htf = {};
    try {
      htf = await this.loadHtf(item, chart);
    } catch (error) {
      if (token !== item.token) return;
      item.error = `не удалось загрузить данные другого таймфрейма: ${error.message}`;
      this.renderLegend();
      return;
    }
    if (token !== item.token || chartToken !== chart.token) return;
    const settings = {};
    for (const def of item.compiled.inputs) {
      if (item.settings[def.key] !== undefined) settings[def.key] = item.settings[def.key];
    }
    const result = execute(item.compiled, chart.bars, {
      settings,
      htf,
      symbol: chart.instrument.symbol,
      intervalCode: chart.interval.code,
      mintick: Number(chart.instrument.tick) || 0.01,
      fg: css("--text") || "#EBEBF0",
      bg: css("--chart") || "#1A1A1A",
    });
    item.result = result;
    const problems = [item.compiled.warnings.join("; "), result.error].filter(Boolean);
    item.error = problems.length ? problems.join("; ") : null;
    this.render(item, chart);
    this.syncBarColors();
    this.renderLegend();
  }

  // MARK: Отрисовка

  ensurePane(item, chart) {
    if (item.pane) return item.pane;
    const el = h("div", { class: "pane" }, h("div", { class: "pane-title", text: titleOf(item) }));
    this.ui.panes.append(el);
    const colors = { background: css("--chart"), text: css("--dim"), grid: css("--grid"), border: css("--line") };
    const sub = window.LightweightCharts.createChart(el, {
      autoSize: true,
      layout: { background: { type: "solid", color: colors.background }, textColor: colors.text, fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif", fontSize: 11 },
      grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
      rightPriceScale: { borderColor: colors.border, minimumWidth: 64 },
      timeScale: { visible: false, rightOffset: 6 },
      crosshair: { mode: 0 },
    });
    sub.timeScale().subscribeVisibleLogicalRangeChange((range) => this.syncFrom(sub, range));
    const base = sub.addLineSeries({ color: "rgba(0,0,0,0)", lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
    item.pane = { el, chart: sub, base };
    const range = chart.chart.timeScale().getVisibleLogicalRange();
    if (range) sub.timeScale().setVisibleLogicalRange(range);
    return item.pane;
  }

  teardown(item) {
    const chart = this.ui.chart();
    if (item.prim && item.host) {
      try { item.host.detachPrimitive(item.prim); } catch { /* уже снят */ }
    }
    item.prim = null;
    item.host = null;
    for (const entry of item.series.values()) {
      try { entry.owner.removeSeries(entry.series); } catch { /* график закрыт */ }
    }
    item.series.clear();
    item.priceLines = [];
    if (item.pane) {
      try { item.pane.chart.remove(); } catch { /* уже удалён */ }
      item.pane.el.remove();
      item.pane = null;
    }
    item.result = null;
    if (chart) chart.setBarColors(new Map());
  }

  render(item, chart) {
    const r = item.result;
    const overlay = item.compiled.info.overlay !== false;
    const owner = overlay ? chart.chart : this.ensurePane(item, chart).chart;
    if (overlay && item.pane) {
      try { item.pane.chart.remove(); } catch { /* уже удалён */ }
      item.pane.el.remove();
      item.pane = null;
      item.series.clear();
      item.prim = null;
    }
    const host = overlay ? chart.candles : item.pane.base;
    const times = chart.bars.map((b) => b.time);

    if (!overlay) {
      item.pane.base.setData(times.map((time) => ({ time })));
      const title = item.pane.el.querySelector(".pane-title");
      if (title) title.textContent = titleOf(item);
    }

    // линии, столбики, горизонтальные уровни
    for (const line of item.priceLines) {
      try { line.series.removePriceLine(line.line); } catch { /* ряд уже удалён */ }
    }
    item.priceLines = [];
    const wanted = new Set();
    r.plots.forEach((p, index) => {
      if (p.hline) {
        if (p.price !== null && p.price !== undefined) {
          const style = String(p.style).includes("solid") ? 0 : String(p.style).includes("dotted") ? 1 : 2;
          const line = host.createPriceLine({ price: p.price, color: p.color || "rgba(120,123,134,1)", lineWidth: Math.min(4, Math.max(1, p.width || 1)), lineStyle: style, axisLabelVisible: false, title: "" });
          item.priceLines.push({ series: host, line });
        }
        return;
      }
      if (p.hidden) return;
      const histogram = p.style === "plot.style_histogram" || p.style === "plot.style_columns";
      const dots = p.style === "plot.style_circles" || p.style === "plot.style_cross";
      const kind = histogram ? "hist" : dots ? "dots" : p.style === "plot.style_stepline" ? "step" : "line";
      const key = `${index}:${kind}`;
      wanted.add(key);
      let entry = item.series.get(key);
      if (!entry) {
        let series;
        if (histogram) series = owner.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false, base: p.histbase || 0, priceScaleId: overlay ? "right" : undefined });
        else {
          series = owner.addLineSeries({
            priceLineVisible: false, lastValueVisible: !overlay, crosshairMarkerVisible: false,
            lineWidth: Math.min(4, Math.max(1, Math.round(p.width || 1))),
            lineType: kind === "step" ? 1 : 0,
            lineVisible: kind !== "dots",
            pointMarkersVisible: kind === "dots",
            pointMarkersRadius: 2,
          });
        }
        entry = { series, owner };
        item.series.set(key, entry);
      }
      const base = (p.colors && p.colors.find(Boolean)) || DEFAULT_PLOT_COLOR;
      entry.series.applyOptions({ color: base, lineWidth: Math.min(4, Math.max(1, Math.round(p.width || 1))) });
      const data = new Array(times.length);
      for (let i = 0; i < times.length; i += 1) {
        const v = p.data[i];
        if (v === null || v === undefined) data[i] = { time: times[i] };
        else {
          const point = { time: times[i], value: v };
          const c = p.colors && p.colors[i];
          if (c) point.color = c;
          data[i] = point;
        }
      }
      entry.series.setData(data);
    });
    for (const [key, entry] of [...item.series]) {
      if (!wanted.has(key)) {
        try { entry.owner.removeSeries(entry.series); } catch { /* уже удалён */ }
        item.series.delete(key);
      }
    }

    // примитив для коробок, линий, подписей, фигур, фона и заливок
    if (item.host !== host && item.prim) {
      try { item.host.detachPrimitive(item.prim); } catch { /* уже снят */ }
      item.prim = null;
    }
    if (!item.prim) {
      item.prim = new DrawPrimitive();
      host.attachPrimitive(item.prim);
      item.host = host;
    }
    const valueOf = (index) => {
      const p = r.plots[index];
      if (!p) return () => null;
      if (p.hline) return () => p.price;
      return (i) => (p.data[i] === undefined ? null : p.data[i]);
    };
    item.prim.set({
      boxes: r.boxes, lines: r.lines, labels: r.labels, shapes: r.shapes,
      bg: r.bg.some(Boolean) ? r.bg : null,
      fills: r.fills.map((f) => ({ a: valueOf(f.a), b: valueOf(f.b), colors: f.colors })),
      fg: css("--text"),
    });
  }

  syncBarColors() {
    const chart = this.ui.chart();
    if (!chart) return;
    const merged = new Map();
    for (const item of this.items) {
      if (!item.visible || !item.result || !item.result.barcolors) continue;
      for (const [bar, color] of item.result.barcolors) merged.set(bar, color);
    }
    chart.setBarColors(merged);
  }

  // MARK: Плашки на графике

  renderLegend() {
    const box = this.ui.legend;
    const icon = (path) => {
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("width", "18");
      svg.setAttribute("height", "18");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "2");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      for (const d of path) {
        const p = document.createElementNS(ns, "path");
        p.setAttribute("d", d);
        svg.append(p);
      }
      return svg;
    };
    const EYE = ["M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"];
    const EYE_OFF = ["M17.94 17.94A10.9 10.9 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.06-5.94", "M9.9 4.24A9.1 9.1 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19", "M1 1l22 22"];
    const GEAR = ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"];
    const CLOSE = ["M18 6L6 18", "M6 6l12 12"];
    fill(box, this.items.map((item) => h("div", { class: "ind-wrap" },
      h("div", { class: `ind-row${item.visible ? "" : " off"}` },
        h("span", { class: "ind-name", text: titleOf(item) }),
        h("button", { type: "button", class: "ind-eye", "aria-label": item.visible ? "Скрыть индикатор" : "Показать индикатор", onclick: () => this.toggle(item) }, icon(item.visible ? EYE : EYE_OFF)),
        h("button", { type: "button", class: "ind-gear", "aria-label": "Настройки индикатора", onclick: () => this.openSettings(item) }, icon(GEAR)),
        h("button", { type: "button", class: "ind-del", "aria-label": "Удалить с графика", onclick: () => this.remove(item) }, icon(CLOSE))),
      item.error ? h("div", { class: "ind-err", text: item.error }) : null)));
  }

  // MARK: Окно «Индикаторы»

  async openList() {
    const dlg = this.ui.listDialog;
    const body = dlg.querySelector("#ind-list-body");
    if (!dlg.open) dlg.showModal();
    const paint = (...nodes) => fill(body, ...nodes);
    const repo = detectRepo();
    const repoRow = (message) => {
      const input = h("input", { type: "text", placeholder: "владелец/репозиторий", value: repo, autocapitalize: "off", autocorrect: "off", spellcheck: "false" });
      return h("div", { class: "set-row" },
        message ? h("p", { class: "hint", text: message }) : null,
        h("label", { text: "Репозиторий GitHub с папкой indicators" }), input,
        h("button", { type: "button", class: "btn", text: "Сохранить и загрузить", onclick: () => { store.set(REPO_KEY, input.value.trim()); this.openList(); } }));
    };
    if (!repo) {
      paint(repoRow("Не удалось определить репозиторий по адресу приложения. Укажите его вручную."));
      return;
    }
    paint(h("p", { class: "hint", text: "Загружаю список…" }));
    let files;
    try {
      files = await listIndicators(repo);
    } catch (error) {
      paint(h("p", { class: "msg", text: error.message }), repoRow(""));
      return;
    }
    this.catalog = files;
    this.refreshFromCatalog(files);
    const draw = () => {
      if (!files.length) {
        paint(h("p", { class: "hint", text: "В папке indicators пока нет файлов .pine. Добавьте их в репозиторий — список обновится сам." }), repoRow(""));
        return;
      }
      paint(
        h("p", { class: "hint", text: `Репозиторий: ${repo}` }),
        files.map((file) => {
          const added = this.items.find((i) => i.path === file.path);
          const button = h("button", { type: "button", class: "btn", text: added ? "Убрать" : "Добавить" });
          button.addEventListener("click", async () => {
            button.disabled = true;
            try {
              if (added) this.remove(added);
              else await this.add(file);
            } catch (error) {
              paint(h("p", { class: "msg", text: error.message }));
              setTimeout(draw, 2500);
              return;
            }
            draw();
          });
          return h("div", { class: "ind-item" }, h("span", { class: "i-name", text: file.name.replace(/\.pine$/i, "") }), button);
        }),
        repoRow(""));
    };
    draw();
  }

  // MARK: Окно настроек

  openSettings(item) {
    const dlg = this.ui.settingsDialog;
    const body = dlg.querySelector("#ind-set-body");
    dlg.querySelector("#dlg-ind-set-title").textContent = titleOf(item);
    if (!item.compiled) {
      fill(body, h("p", { class: "msg", text: item.error || "Скрипт не разобран" }));
      dlg.querySelector("#ind-set-ok").onclick = () => dlg.close();
      dlg.querySelector("#ind-set-cancel").onclick = () => dlg.close();
      dlg.querySelector("#ind-set-default").onclick = () => {};
      dlg.showModal();
      return;
    }
    const inputs = item.compiled.inputs;
    let draft = {};
    for (const def of inputs) draft[def.key] = item.settings[def.key] !== undefined ? item.settings[def.key] : def.def;

    const control = (def) => {
      const tip = def.tooltip ? h("div", { class: "tip", text: def.tooltip }) : null;
      const value = draft[def.key];
      if (def.kind === "bool") {
        const box = h("input", { type: "checkbox" });
        box.checked = value === true;
        box.addEventListener("change", () => { draft[def.key] = box.checked; });
        return h("div", { class: "set-row" }, h("label", { class: "set-check" }, box, h("span", { text: def.title })), tip);
      }
      if (def.kind === "color") {
        const { hex, alpha } = splitColor(value);
        const picker = h("input", { type: "color", value: hex });
        const slider = h("input", { type: "range", min: "0", max: "100", step: "1", value: String(Math.round(alpha * 100)) });
        const out = h("span", { class: "tip", text: `${Math.round(alpha * 100)}%` });
        const apply = () => { draft[def.key] = joinColor(picker.value, Number(slider.value) / 100); out.textContent = `${slider.value}%`; };
        picker.addEventListener("input", apply);
        slider.addEventListener("input", apply);
        return h("div", { class: "set-row" }, h("label", { text: def.title }), h("div", { class: "color-row" }, picker, slider, out), tip);
      }
      if (def.kind === "source" || (def.options && def.options.length)) {
        const options = def.kind === "source" ? SOURCES : def.options;
        const select = h("select", {}, options.map((o) => h("option", { value: o, text: o })));
        select.value = String(value);
        select.addEventListener("change", () => { draft[def.key] = select.value; });
        return h("div", { class: "set-row" }, h("label", { text: def.title }), select, tip);
      }
      if (def.kind === "int" || def.kind === "float") {
        const input = h("input", {
          type: "number", inputmode: def.kind === "int" ? "numeric" : "decimal", value: String(value),
          min: def.min === null ? null : String(def.min), max: def.max === null ? null : String(def.max),
          step: def.step === null ? (def.kind === "int" ? "1" : "any") : String(def.step),
        });
        input.addEventListener("input", () => { draft[def.key] = input.value === "" ? def.def : Number(input.value); });
        return h("div", { class: "set-row" }, h("label", { text: def.title }), input, tip);
      }
      const input = h("input", { type: "text", value: String(value), autocapitalize: "off", autocorrect: "off" });
      input.addEventListener("input", () => { draft[def.key] = input.value; });
      return h("div", { class: "set-row" }, h("label", { text: def.title }), input, tip);
    };

    const paint = () => {
      const groups = [];
      for (const def of inputs) {
        let g = groups.find((x) => x.name === def.group);
        if (!g) { g = { name: def.group, defs: [] }; groups.push(g); }
        g.defs.push(def);
      }
      fill(body,
        inputs.length ? null : h("p", { class: "hint", text: "У этого индикатора нет настроек." }),
        groups.flatMap((g) => [g.name ? h("div", { class: "set-group", text: g.name }) : null, ...g.defs.map(control)]));
    };
    paint();
    dlg.querySelector("#ind-set-default").onclick = () => {
      draft = {};
      for (const def of inputs) draft[def.key] = def.def;
      paint();
    };
    dlg.querySelector("#ind-set-cancel").onclick = () => dlg.close();
    dlg.querySelector("#ind-set-ok").onclick = () => {
      const next = {};
      for (const def of inputs) {
        const v = coerceInput(def, draft[def.key]);
        const shown = def.kind === "source" ? v.__src : v;
        const defShown = def.kind === "source" ? def.def : coerceInput(def, def.def);
        if (shown !== defShown) next[def.key] = shown;
      }
      item.settings = next;
      this.persist();
      dlg.close();
      if (item.visible) this.recompute(item);
    };
    dlg.showModal();
  }
}
