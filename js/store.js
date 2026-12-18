// Хранилище настроек приложения в браузере телефона. Любая ошибка (приватный режим, переполнение,
// очищенные данные сайта) не должна ломать приложение, поэтому каждое обращение в try/catch.

const PREFIX = "tm.";

export const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(PREFIX + key);
    } catch {
      /* нечего делать */
    }
  },
  /** Удаляет все данные приложения (ключи, избранное, настройки). */
  clearAll() {
    try {
      const own = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const name = localStorage.key(i);
        if (name && name.startsWith(PREFIX)) own.push(name);
      }
      own.forEach((name) => localStorage.removeItem(name));
    } catch {
      /* нечего делать */
    }
  },
};
