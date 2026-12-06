// Переклади в інтерфейсі. Самі тексти — у src-tauri/lang.json (один словник для всього лаунчера).
//
// У HTML:  data-i18n="ключ"        → текст елемента
//          data-i18n-title="ключ"  → підказка при наведенні

let I18N = {};

/** Перекласти ключ і підставити значення: t("servers.online", { n: 3 }) */
function t(key, vars = {}) {
  const text = I18N[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/** Завантажити словник поточної мови і перекласти сторінку */
async function initI18n() {
  const { lang, dict } = await window.launcher.getTranslations();
  I18N = dict;
  document.documentElement.lang = lang;
  document.title = t("brand");
  for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll("[data-i18n-title]")) el.title = t(el.dataset.i18nTitle);
}
