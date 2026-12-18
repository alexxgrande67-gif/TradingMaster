// Ключи Bybit на телефоне. Есть два режима:
//  * «запомнить»: ключ и секрет шифруются паролем (PBKDF2-SHA256 → AES-256-GCM) и лежат в
//    хранилище браузера только в зашифрованном виде; при запуске их открывает пароль;
//  * «не запоминать»: ключ живёт только в памяти страницы и пропадает при закрытии приложения.
// Открытый ключ никогда не пишется на диск, не отправляется никуда, кроме Bybit, и не попадает в логи.

import { store } from "./store.js";

const ITERATIONS = 600_000;
const VAULT = "vault";
export const MIN_PASSWORD = 8;

let session = null; // { key, secret } в памяти, пока приложение открыто и разблокировано

const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function derive(password, salt, iterations) {
  const material = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]);
}

/** Есть ли сохранённые (зашифрованные) ключи. */
export const hasSaved = () => Boolean(store.get(VAULT, null));

/** Разблокированы ли ключи сейчас (в памяти). */
export const isUnlocked = () => session !== null;

/** Ключи из памяти или `null`. */
export const credentials = () => session;

/** Шифрует ключи паролем и сохраняет. Возвращает false, если хранилище браузера недоступно. */
export async function save(password, creds) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) {
    throw new Error(`Пароль короче ${MIN_PASSWORD} символов`);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cryptoKey = await derive(password, salt, ITERATIONS);
  const plain = new TextEncoder().encode(JSON.stringify({ key: creds.key, secret: creds.secret }));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plain);
  const stored = store.set(VAULT, {
    v: 1,
    iterations: ITERATIONS,
    salt: toB64(salt),
    iv: toB64(iv),
    data: toB64(sealed),
  });
  if (!stored) throw new Error("Браузер не разрешил сохранить данные");
  session = { key: creds.key, secret: creds.secret };
}

/** Открывает сохранённые ключи паролем. Неверный пароль → ошибка `WRONG_PASSWORD`. */
export async function unlock(password) {
  const vault = store.get(VAULT, null);
  if (!vault) throw new Error("Сохранённых ключей нет");
  try {
    const cryptoKey = await derive(password, fromB64(vault.salt), vault.iterations);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(vault.iv) }, cryptoKey, fromB64(vault.data));
    const creds = JSON.parse(new TextDecoder().decode(plain));
    session = { key: creds.key, secret: creds.secret };
    return session;
  } catch {
    const error = new Error("Неверный пароль");
    error.code = "WRONG_PASSWORD";
    throw error;
  }
}

/** Режим «не запоминать»: ключ только в памяти, на диск не пишется. */
export function holdInMemory(creds) {
  store.remove(VAULT);
  session = { key: creds.key, secret: creds.secret };
}

/** Убирает ключи из памяти (зашифрованная копия остаётся). */
export function lock() {
  session = null;
}

/** Удаляет ключи отовсюду: из памяти и из хранилища. */
export function forget() {
  store.remove(VAULT);
  session = null;
}
