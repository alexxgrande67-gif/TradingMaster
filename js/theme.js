// Тема приложения: «Как в системе», «Тёмная», «Светлая». Цвета берутся из палитры терминала
// (см. css/app.css); здесь только выбор темы и оповещение графиков об её смене.

import { store } from "./store.js";

export const THEMES = [
  { id: "system", label: "Как в системе" },
  { id: "dark", label: "Тёмная" },
  { id: "light", label: "Светлая" },
];

const media = window.matchMedia("(prefers-color-scheme: light)");

export function current() {
  const id = store.get("theme", "system");
  return THEMES.some((t) => t.id === id) ? id : "system";
}

/** Светлая ли тема сейчас (с учётом системной). */
export const isLight = () => {
  const id = current();
  return id === "light" || (id === "system" && media.matches);
};

export function apply() {
  const id = current();
  const root = document.documentElement;
  if (id === "system") root.removeAttribute("data-theme");
  else root.dataset.theme = id;
  // Цвет строки состояния и верхней панели iOS.
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.append(meta);
  }
  meta.content = getComputedStyle(root).getPropertyValue("--chrome").trim() || "#181d20";
  window.dispatchEvent(new Event("tm-theme"));
}

export function set(id) {
  if (!THEMES.some((t) => t.id === id)) return;
  store.set("theme", id);
  apply();
}

// Системная тема может смениться, пока приложение открыто.
media.addEventListener("change", () => {
  if (current() === "system") apply();
});
