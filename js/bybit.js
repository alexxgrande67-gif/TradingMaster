// Работа с Bybit: публичные данные, подписанные запросы и потоки цен. Всё идёт прямо с телефона,
// посредников нет. Ничего из ответов Bybit не вставляется в страницу как разметка.

import { store } from "./store.js";

export const HOSTS = {
  "api.bybit.com": "stream.bybit.com",
  "api.bytick.com": "stream.bytick.com",
};
const DEFAULT_HOST = "api.bybit.com";

export function host() {
  const chosen = store.get("host", DEFAULT_HOST);
  return Object.hasOwn(HOSTS, chosen) ? chosen : DEFAULT_HOST;
}
export const setHost = (name) => {
  if (Object.hasOwn(HOSTS, name)) store.set("host", name);
};

export class ApiError extends Error {
  constructor(message, { code = null, status = null, rateLimited = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

async function request(path, params, { headers = {}, timeoutMs = 15_000 } = {}) {
  const query = new URLSearchParams(params).toString();
  const url = `https://${host()}${path}${query ? `?${query}` : ""}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, { headers, signal: controller.signal, cache: "no-store" });
  } catch (error) {
    throw new ApiError(
      error && error.name === "AbortError" ? "Bybit не ответил за 15 секунд" : "Нет связи с Bybit");
  } finally {
    clearTimeout(timer);
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    /* не JSON */
  }
  if (response.status === 429 || response.status === 403 || (body && body.retCode === 10006)) {
    throw new ApiError("Достигнут лимит запросов Bybit. Подождите минуту.", {
      status: response.status, code: body && body.retCode, rateLimited: true });
  }
  if (!body || typeof body.retCode !== "number") {
    throw new ApiError(`Bybit ответил ошибкой (HTTP ${response.status})`, { status: response.status });
  }
  if (body.retCode !== 0) {
    throw new ApiError(body.retMsg || "Ошибка Bybit", { code: body.retCode, status: response.status });
  }
  return body.result;
}

// MARK: Подписанные запросы

const hex = (buffer) =>
  Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, "0")).join("");

async function sign(secret, text) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
}

/** GET-запрос с подписью. Параметры подписываются в том же порядке, в каком уходят. */
export async function signedGet(path, params, creds) {
  const query = new URLSearchParams(params).toString();
  const timestamp = String(Date.now());
  const recvWindow = "10000";
  const signature = await sign(creds.secret, timestamp + creds.key + recvWindow + query);
  return request(path, params, {
    headers: {
      "X-BAPI-API-KEY": creds.key,
      "X-BAPI-TIMESTAMP": timestamp,
      "X-BAPI-RECV-WINDOW": recvWindow,
      "X-BAPI-SIGN": signature,
    },
  });
}

/**
 * Права ключа. Возвращает разобранные сведения: только чтение или нет, есть ли право вывода
 * средств, привязка по IP, срок действия.
 */
export async function inspectKey(creds) {
  const info = await signedGet("/v5/user/query-api", {}, creds);
  const permissions = info.permissions || {};
  const flat = JSON.stringify(permissions);
  return {
    readOnly: Number(info.readOnly) === 1,
    canWithdraw: /withdraw/i.test(flat),
    ips: Array.isArray(info.ips) ? info.ips.filter((ip) => ip && ip !== "*") : [],
    expiresAt: info.expiredAt && !info.expiredAt.startsWith("1970") ? info.expiredAt : null,
    note: typeof info.note === "string" ? info.note : "",
  };
}

// MARK: Рынки

/** Интервалы свечей: код Bybit, подпись, длительность в секундах. */
export const INTERVALS = [
  { code: "1", label: "1м", seconds: 60 },
  { code: "3", label: "3м", seconds: 180 },
  { code: "5", label: "5м", seconds: 300 },
  { code: "15", label: "15м", seconds: 900 },
  { code: "30", label: "30м", seconds: 1800 },
  { code: "60", label: "1ч", seconds: 3600 },
  { code: "120", label: "2ч", seconds: 7200 },
  { code: "240", label: "4ч", seconds: 14_400 },
  { code: "D", label: "1Д", seconds: 86_400 },
  { code: "W", label: "1Н", seconds: 604_800 },
  { code: "M", label: "1М", seconds: 2_592_000 },
];

const INSTRUMENTS_TTL_MS = 6 * 60 * 60 * 1000;
// Меняется вместе с набором полей в списке рынков: старый кэш без новых полей не подходит.
const INSTRUMENTS_VERSION = 2;

/** Одна запись списка: идентификатор для пользователя (BTCUSDT.P — бессрочный, BTCUSDT — спот). */
const toInstrument = (item, category) => {
  const lot = item.lotSizeFilter || {};
  const lev = item.leverageFilter || {};
  return {
    id: category === "linear" ? `${item.symbol}.P` : item.symbol,
    symbol: item.symbol,
    category,
    base: item.baseCoin,
    quote: item.quoteCoin,
    tick: item.priceFilter && item.priceFilter.tickSize ? item.priceFilter.tickSize : "0.01",
    // Правила для расчёта позиции (у спота плеча нет).
    qtyStep: lot.qtyStep || lot.basePrecision || "0.001",
    minQty: lot.minOrderQty || "0.001",
    minLeverage: lev.minLeverage || "1",
    maxLeverage: lev.maxLeverage || "1",
    leverageStep: lev.leverageStep || "0.01",
  };
};

async function fetchCategory(category) {
  const out = [];
  let cursor = "";
  for (let page = 0; page < 10; page += 1) {
    const params = { category, limit: "1000" };
    if (cursor) params.cursor = cursor;
    const result = await request("/v5/market/instruments-info", params);
    for (const item of result.list || []) {
      if (item.status !== "Trading") continue;
      if (category === "linear" && item.contractType !== "LinearPerpetual") continue;
      out.push(toInstrument(item, category));
    }
    cursor = result.nextPageCursor || "";
    if (!cursor) break;
  }
  return out;
}

/** Список рынков (бессрочные и спот). Кэш на 6 часов; без сети отдаёт устаревший кэш. */
export async function loadInstruments({ force = false } = {}) {
  const cached = store.get("instruments", null);
  const usable = cached && cached.v === INSTRUMENTS_VERSION;
  const fresh = usable && Date.now() - cached.at < INSTRUMENTS_TTL_MS && cached.host === host();
  if (fresh && !force) return cached.list;
  try {
    const [linear, spot] = await Promise.all([fetchCategory("linear"), fetchCategory("spot")]);
    const list = [...linear, ...spot];
    if (!list.length) throw new ApiError("Bybit вернул пустой список рынков");
    store.set("instruments", { v: INSTRUMENTS_VERSION, at: Date.now(), host: host(), list });
    return list;
  } catch (error) {
    if (usable && cached.list.length) return cached.list;
    throw error;
  }
}

const toBar = (row) => ({
  time: Math.floor(Number(row[0]) / 1000),
  open: Number(row[1]),
  high: Number(row[2]),
  low: Number(row[3]),
  close: Number(row[4]),
  volume: Number(row[5]),
});

/** Свечи по возрастанию времени. `endMs` — самая поздняя свеча (включительно). */
export async function loadKlines(instrument, interval, { limit = 500, endMs = null } = {}) {
  const params = {
    category: instrument.category,
    symbol: instrument.symbol,
    interval,
    limit: String(limit),
  };
  if (endMs !== null) params.end = String(endMs);
  const result = await request("/v5/market/kline", params);
  const bars = (result.list || []).map(toBar).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close));
  bars.sort((a, b) => a.time - b.time);
  return bars.filter((bar, index) => index === 0 || bar.time !== bars[index - 1].time);
}

// MARK: Потоки цен

/**
 * Публичный поток (WebSocket) с переподключением. Закрытая вкладка или свёрнутое приложение
 * на iPhone рвут соединение, поэтому при возврате соединение проверяется и при необходимости
 * открывается заново; `onResume` позволяет догрузить пропущенные свечи.
 */
export function openFeed({ category, topics, onMessage, onState, onResume }) {
  const url = `wss://${HOSTS[host()]}/v5/public/${category === "linear" ? "linear" : "spot"}`;
  let socket = null;
  let closed = false;
  let attempt = 0;
  let pingTimer = null;
  let retryTimer = null;
  let opened = false;

  const state = (value) => {
    if (!closed) onState(value);
  };

  const connect = () => {
    clearTimeout(retryTimer);
    if (closed) return;
    state("connecting");
    try {
      socket = new WebSocket(url);
    } catch {
      retry();
      return;
    }
    const mine = socket;
    mine.onopen = () => {
      if (closed || mine !== socket) return;
      attempt = 0;
      mine.send(JSON.stringify({ op: "subscribe", args: topics }));
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (mine.readyState === WebSocket.OPEN) mine.send(JSON.stringify({ op: "ping" }));
      }, 20_000);
      state("live");
      if (opened) onResume();
      opened = true;
    };
    mine.onmessage = (event) => {
      let message = null;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message && message.topic) onMessage(message);
    };
    mine.onclose = () => {
      if (mine !== socket) return;
      clearInterval(pingTimer);
      if (!closed) {
        state("offline");
        retry();
      }
    };
    mine.onerror = () => {
      try {
        mine.close();
      } catch {
        /* уже закрыт */
      }
    };
  };

  const retry = () => {
    clearTimeout(retryTimer);
    attempt += 1;
    retryTimer = setTimeout(connect, Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4)));
  };

  const onVisible = () => {
    if (document.visibilityState !== "visible" || closed) return;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      attempt = 0;
      connect();
    } else {
      onResume();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  connect();

  return {
    close() {
      closed = true;
      clearInterval(pingTimer);
      clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onVisible);
      try {
        socket && socket.close();
      } catch {
        /* уже закрыт */
      }
    },
  };
}
