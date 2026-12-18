// Ставит выбранную тему до первой отрисовки, чтобы страница не мигала другим цветом при запуске.
(function () {
  try {
    var raw = localStorage.getItem("tm.theme");
    var theme = raw ? JSON.parse(raw) : "system";
    if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
  } catch (e) { /* без сохранённой темы работает системная */ }
})();
