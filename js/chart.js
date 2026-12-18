// График: свечи и объём на Lightweight Charts (копия лежит в vendor/, из интернета не грузится).
// Загрузка истории вглубь при прокрутке влево, живая свеча и цена из потока Bybit.

import { openFeed, loadKlines, INTERVALS } from "./bybit.js";
import { decimalsOf } from "./dom.js";

const HISTORY_PAGE = 500;
const LOAD_MORE_WHEN_BARS_LEFT = 30;

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function palette() {
  return {
    background: css("--chart"),
    text: css("--dim"),
    grid: css("--grid"),
    border: css("--line"),
    up: css("--up"),
    down: css("--down"),
  };
}

const pad = (n) => String(n).padStart(2, "0");

export class ChartView {
  /**
   * @param {HTMLElement} container элемент, в котором рисуется график
   * @param {{onStatus(s), onTicker(t), onLegend(bar|null)}} hooks
   */
  constructor(container, hooks) {
    this.hooks = hooks;
    this.instrument = null;
    this.interval = INTERVALS[5];
    this.bars = [];
    this.feed = null;
    this.token = 0;
    this.loadingMore = false;
    this.exhausted = false;
    this.ticker = { last: NaN, change: NaN };
    this.listeners = new Set();
    this.barColors = new Map();
    this.barColorSig = "";

    const colors = palette();
    this.chart = window.LightweightCharts.createChart(container, {
      autoSize: true,
      layout: {
        background: { type: "solid", color: colors.background },
        textColor: colors.text,
        fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
        fontSize: 11,
      },
      grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
      crosshair: { mode: 0 },
      rightPriceScale: { borderColor: colors.border, scaleMargins: { top: 0.1, bottom: 0.22 }, minimumWidth: 64 },
      timeScale: {
        borderColor: colors.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
        tickMarkFormatter: (time, type) => this.tick(time, type),
      },
      localization: { timeFormatter: (time) => this.label(time) },
    });
    this.candles = this.chart.addCandlestickSeries({
      upColor: colors.up,
      downColor: colors.down,
      wickUpColor: colors.up,
      wickDownColor: colors.down,
      borderVisible: false,
    });
    this.volume = this.chart.addHistogramSeries({
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.chart.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    this.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (range && range.from < LOAD_MORE_WHEN_BARS_LEFT) this.loadMore();
    });
    this.chart.subscribeCrosshairMove((param) => {
      const bar = param && param.time ? param.seriesData.get(this.candles) : null;
      this.hooks.onLegend(bar || null);
    });

    this.onScheme = () => this.restyle();
    window.addEventListener("tm-theme", this.onScheme);
  }

  // MARK: Подписи времени (в часовом поясе телефона)

  tick(time, type) {
    const d = new Date(Number(time) * 1000);
    if (type === 0) return String(d.getFullYear());
    if (type === 1) return d.toLocaleDateString("ru-RU", { month: "short" }).replace(".", "");
    if (type === 2) return String(d.getDate());
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  label(time) {
    const d = new Date(Number(time) * 1000);
    const date = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
    return this.interval.seconds >= 86_400 ? date : `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  restyle() {
    const colors = palette();
    this.chart.applyOptions({
      layout: { background: { type: "solid", color: colors.background }, textColor: colors.text },
      grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
      rightPriceScale: { borderColor: colors.border },
      timeScale: { borderColor: colors.border },
    });
    this.candles.applyOptions({
      upColor: colors.up, downColor: colors.down, wickUpColor: colors.up, wickDownColor: colors.down,
    });
    this.paintVolume();
  }

  // MARK: Данные

  volumeColor(bar, colors = palette()) {
    return (bar.close >= bar.open ? colors.up : colors.down) + "55";
  }

  paintVolume() {
    const colors = palette();
    this.volume.setData(
      this.bars.map((b) => ({ time: b.time, value: b.volume, color: this.volumeColor(b, colors) })));
  }

  /** Точка свечи; цвет подкрашивается индикаторами (barcolor). */
  candlePoint(bar, index) {
    const point = { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close };
    const color = this.barColors.get(index);
    if (color) {
      point.color = color;
      point.wickColor = color;
      point.borderColor = color;
    }
    return point;
  }

  paintAll() {
    this.candles.setData(this.bars.map((bar, index) => this.candlePoint(bar, index)));
    this.paintVolume();
  }

  /** Цвета свечей от индикаторов: Map(индекс свечи → цвет); позднее добавленный индикатор рисует поверх. */
  setBarColors(map) {
    const sig = [...map].map(([i, c]) => `${i}:${c}`).join(",");
    if (sig === this.barColorSig) return;
    this.barColorSig = sig;
    this.barColors = map;
    if (this.bars.length) this.candles.setData(this.bars.map((bar, index) => this.candlePoint(bar, index)));
  }

  /** Подписка на изменения данных: kind = "reset" | "more" | "tail" | "bar". */
  onData(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(kind) {
    for (const fn of this.listeners) {
      try { fn(kind); } catch { /* ошибка индикатора не должна ломать график */ }
    }
  }

  applyPriceFormat() {
    const decimals = decimalsOf(this.instrument.tick);
    this.candles.applyOptions({
      priceFormat: { type: "price", precision: decimals, minMove: Number(this.instrument.tick) || 0.01 },
    });
    this.decimals = decimals;
  }

  /** Открывает рынок на заданном интервале. Предыдущий график и поток закрываются. */
  async open(instrument, interval) {
    const token = (this.token += 1);
    this.closeFeed();
    this.instrument = instrument;
    this.interval = interval;
    this.bars = [];
    this.barColors = new Map();
    this.barColorSig = "";
    this.exhausted = false;
    this.loadingMore = false;
    this.ticker = { last: NaN, change: NaN };
    this.candles.setData([]);
    this.volume.setData([]);
    this.emit("clear");
    this.hooks.onTicker({ last: NaN, change: NaN, decimals: decimalsOf(instrument.tick) });
    this.hooks.onLegend(null);
    this.applyPriceFormat();
    this.hooks.onStatus({ kind: "loading" });
    try {
      const bars = await loadKlines(instrument, interval.code, { limit: HISTORY_PAGE });
      if (token !== this.token) return;
      if (!bars.length) {
        this.hooks.onStatus({ kind: "error", message: "По этому рынку нет свечей" });
        return;
      }
      this.bars = bars;
      this.paintAll();
      this.chart.timeScale().scrollToRealTime();
      this.hooks.onStatus({ kind: "ok" });
      this.emit("reset");
      this.openFeed(token);
    } catch (error) {
      if (token !== this.token) return;
      this.hooks.onStatus({ kind: "error", message: error.message || "Не удалось загрузить график" });
    }
  }

  /** Повторяет загрузку текущего графика. */
  reload() {
    if (this.instrument) return this.open(this.instrument, this.interval);
    return undefined;
  }

  async loadMore() {
    if (this.loadingMore || this.exhausted || !this.bars.length || !this.instrument) return;
    const token = this.token;
    this.loadingMore = true;
    try {
      const first = this.bars[0].time;
      const older = await loadKlines(this.instrument, this.interval.code, {
        limit: HISTORY_PAGE,
        endMs: first * 1000 - 1,
      });
      if (token !== this.token) return;
      const fresh = older.filter((b) => b.time < first);
      if (!fresh.length) {
        this.exhausted = true;
        return;
      }
      const range = this.chart.timeScale().getVisibleLogicalRange();
      this.bars = [...fresh, ...this.bars];
      this.paintAll();
      if (range) {
        this.chart.timeScale().setVisibleLogicalRange({
          from: range.from + fresh.length,
          to: range.to + fresh.length,
        });
      }
      this.emit("more");
    } catch (error) {
      // Лимит запросов не должен ломать график: история просто не дозагрузится сейчас.
      if (error && error.rateLimited) this.hooks.onStatus({ kind: "notice", message: error.message });
    } finally {
      this.loadingMore = false;
    }
  }

  // MARK: Поток

  openFeed(token) {
    const { symbol, category } = this.instrument;
    this.feed = openFeed({
      category,
      topics: [`kline.${this.interval.code}.${symbol}`, `tickers.${symbol}`],
      onMessage: (message) => {
        if (token !== this.token) return;
        if (message.topic.startsWith("kline.")) this.onKline(message.data);
        else if (message.topic.startsWith("tickers.")) this.onTicker(message.data);
      },
      onState: (state) => {
        if (token === this.token) this.hooks.onStatus({ kind: "feed", state });
      },
      onResume: () => this.refreshTail(token),
    });
  }

  closeFeed() {
    if (this.feed) this.feed.close();
    this.feed = null;
  }

  onKline(rows) {
    for (const row of rows || []) {
      const bar = {
        time: Math.floor(Number(row.start) / 1000),
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume),
      };
      if (![bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite)) continue;
      this.pushBar(bar);
    }
  }

  /** Добавляет или обновляет последнюю свечу; старые свечи потоком не переписываются. */
  pushBar(bar) {
    const last = this.bars[this.bars.length - 1];
    if (last && bar.time < last.time) return;
    const isNew = !(last && bar.time === last.time);
    if (!isNew) this.bars[this.bars.length - 1] = bar;
    else this.bars.push(bar);
    this.candles.update(this.candlePoint(bar, this.bars.length - 1));
    this.volume.update({ time: bar.time, value: bar.volume, color: this.volumeColor(bar) });
    this.emit(isNew ? "bar" : "tail");
  }

  onTicker(data) {
    if (!data) return;
    const last = Number(data.lastPrice);
    const change = Number(data.price24hPcnt);
    if (Number.isFinite(last)) this.ticker.last = last;
    if (Number.isFinite(change)) this.ticker.change = change * 100;
    this.hooks.onTicker({ ...this.ticker, decimals: this.decimals });
  }

  /** После возврата в приложение или обрыва связи: догружает свечи, пропущенные за это время. */
  async refreshTail(token) {
    try {
      const tail = await loadKlines(this.instrument, this.interval.code, { limit: 200 });
      if (token !== this.token) return;
      for (const bar of tail) this.pushBar(bar);
    } catch {
      /* следующий возврат или сообщение потока повторит попытку */
    }
  }

  // MARK: Управление

  /** Кнопка «A»: масштаб по цене снова подстраивается под видимые свечи. */
  autoscale() {
    this.chart.priceScale("right").applyOptions({ autoScale: true });
    this.chart.timeScale().scrollToRealTime();
  }

  destroy() {
    this.token += 1;
    this.closeFeed();
    window.removeEventListener("tm-theme", this.onScheme);
    this.chart.remove();
  }
}
