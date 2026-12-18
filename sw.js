// Service worker: хранит оболочку приложения для запуска без сети. Онлайн всегда берётся свежая
// версия с сервера (в обход HTTP-кэша), поэтому запущенная сборка не «залипает» на старой.
// Запросы к Bybit сюда не попадают: они идут напрямую и никогда не кэшируются.
importScripts("build.js");

const CACHE = `tm-shell-${globalThis.TM_BUILD}`;
const SHELL = [
  "./",
  "index.html",
  "build.js",
  "theme-boot.js",
  "css/app.css",
  "js/app.js",
  "js/bybit.js",
  "js/chart.js",
  "js/dom.js",
  "js/search.js",
  "js/store.js",
  "js/theme.js",
  "js/ticket.js",
  "js/trade.js",
  "js/indicators.js",
  "js/pine/parse.js",
  "js/pine/interp.js",
  "js/pine/colors.js",
  "js/pine/draw.js",
  "js/vault.js",
  "vendor/lightweight-charts.standalone.production.js",
  "manifest.webmanifest",
  "icons/icon-180.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((path) => new Request(path, { cache: "reload" }))))
      .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(request, { cache: "no-cache" })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request, { ignoreSearch: true })
        .then((cached) => cached || (request.mode === "navigate" ? caches.match("index.html") : Response.error()))));
});
