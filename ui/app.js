// Логіка інтерфейсу лаунчера.
// window.launcher — функції з bridge.js (вхід, сервери, запуск гри).
// t("ключ") — переклад (див. i18n.js і src-tauri/lang.json).

const $ = (id) => document.getElementById(id);
const api = window.launcher;

let servers = [];
let selected = null;
let busy = false;
/** Гра запущена: лаунчером можна користуватися, але другу гру запустити не можна */
let gameRunning = false;
/** Ключ перекладу напису на кнопці, поки лаунчер зайнятий: «Запуск…» або «Перевірка…» */
let busyKey = "play.launching";
let profile = null;
let skinImg = null;
let viewer = null; // 3D-перегляд скіна (створюється при першому відкритті профілю)
let defaultSkins = { classic: null, slim: null }; // Стів і Алекс із файлів гри (поки гравець не має свого скіна)

/** Текст помилки від лаунчера */
const errText = (err) => String(err?.message ?? err);

function show(screen) {
  for (const s of ["loading", "login", "main"]) $(`screen-${s}`).classList.toggle("hidden", s !== screen);
  season.active(screen === "main"); // взимку сніг і сяйво — лише на головному екрані
}

/** "5 год 12 хв" */
function fmtDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (!h && !m) return t("time.lessMinute");
  return [h ? `${h} ${t("time.hours")}` : "", m ? `${m} ${t("time.minutes")}` : ""].filter(Boolean).join(" ");
}

/** "25 листопада 2026" або "25 листопада 2026, 02:57" (місяці — з перекладу, щоб не залежати від системи) */
function fmtDate(iso, withTime = false) {
  const d = new Date(iso);
  const month = t("time.months").split(",")[d.getMonth()];
  const date = `${d.getDate()} ${month} ${d.getFullYear()}`;
  if (!withTime) return date;
  const pad = (n) => String(n).padStart(2, "0");
  return `${date}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ── Старт ──────────────────────────────────────────────────────────────────

/** Заставку «Вирій» при відкритті лаунчера показуємо щонайменше 2 секунди — інакше вона лише блимає */
const SPLASH_MIN_MS = 2000;
const splashSince = performance.now();
const splashWait = () => new Promise((r) => setTimeout(r, Math.max(0, SPLASH_MIN_MS - (performance.now() - splashSince))));

async function start() {
  show("loading");
  $("loading-text").textContent = t("loading.connecting");
  try {
    const session = await api.getSession();
    await splashWait();
    if (session) await openMain(session);
    else show("login");
  } catch (err) {
    // Зворотний відлік до наступної спроби: 5, 4, 3, 2, 1
    const error = errText(err);
    for (let s = 5; s > 0; s--) {
      $("loading-text").textContent = t("loading.failed", { error, s });
      await new Promise((r) => setTimeout(r, 1000));
    }
    start();
  }
}

// ── Вхід / вихід ───────────────────────────────────────────────────────────

$("btn-login").addEventListener("click", async () => {
  $("btn-login").disabled = true;
  $("login-hint").classList.remove("hidden");
  $("login-error").textContent = "";
  try {
    await openMain(await api.login());
  } catch (err) {
    $("login-error").textContent = errText(err);
  } finally {
    $("btn-login").disabled = false;
    $("login-hint").classList.add("hidden");
  }
});

$("btn-logout").addEventListener("click", async () => {
  await api.logout();
  show("login");
});

// ── Головний екран ─────────────────────────────────────────────────────────

/** Сторінка праворуч від лівої панелі: "home" (сервер і «Грати») або "settings" */
function showPage(name) {
  for (const p of ["home", "settings"]) {
    $(`page-${p}`).classList.toggle("hidden", p !== name);
    $(`nav-${p}`).classList.toggle("active", p === name);
    if (p === name) $(`nav-${p}`).setAttribute("aria-current", "page");
    else $(`nav-${p}`).removeAttribute("aria-current");
  }
  // На сторінці налаштувань фон сервера притемнюємо, щоб текст читався
  $("screen-main").classList.toggle("dim", name !== "home");
}

$("nav-home").addEventListener("click", () => showPage("home"));

// Кнопки вікна у правому верхньому куті
$("win-min").addEventListener("click", () => api.minimizeWindow());
$("win-close").addEventListener("click", () => api.closeWindow());

async function openMain(session) {
  drawFace($("user-face"), null, session.profile.name);
  showPage("home");
  show("main");
  loadProfile();
  loadNews();
  await loadServers(true);
}

/** Останній отриманий список серверів (щоб не перемальовувати, якщо нічого не змінилось) */
let serversSig = "";

/** force — перемалювати в будь-якому разі (вхід, зміна мови) */
async function loadServers(force = false) {
  const list = $("server-list");
  try {
    servers = await api.getServers();
  } catch (err) {
    serversSig = "";
    list.textContent = t("servers.loadFailed", { error: errText(err) });
    return;
  }
  const sig = JSON.stringify(servers);
  if (!force && sig === serversSig) return;
  serversSig = sig;
  list.innerHTML = "";
  for (const s of servers) {
    const art = artFor(s.id);
    const el = document.createElement("button");
    el.className = "server-item";
    el.dataset.id = s.id;
    el.title = s.name;
    el.setAttribute("aria-label", s.name);
    el.style.background = `url("${art.file}") ${art.thumb} no-repeat`;
    const dot = document.createElement("span");
    dot.className = `srv-dot ${s.maintenance ? "maint" : s.status?.up ? "up" : "down"}`;
    el.append(dot);
    el.addEventListener("click", () => select(s.id));
    list.append(el);
  }
  if (servers.length) select(selected && servers.some((s) => s.id === selected) ? selected : servers[0].id, true);
}

// Оновлюємо список (онлайн, техроботи) кожні 30 секунд, поки лаунчер відкритий і не зайнятий
setInterval(() => {
  if (!busy && !document.hidden && !$("screen-main").classList.contains("hidden")) loadServers();
}, 30_000);

// ── Арт серверів ───────────────────────────────────────────────────────────
// Кожен сервер має свою картину на все вікно (ui/art/<id>.svg). Немає своєї — загальна.
// Взимку season.art() дає засніжений варіант того самого арту (art/…-winter.svg)
const ART = {
  arcanatech: { file: season.art("art/arcanatech.svg"), thumb: "80% 14% / 340%" },
};
const DEFAULT_ART = { file: season.art("art/default.svg"), thumb: "50% 60% / cover" };
const artFor = (id) => ART[String(id).toLowerCase()] ?? DEFAULT_ART;

function setBackground(art) {
  $("bg").style.backgroundImage = `url("${art.file}")`;
}
setBackground(DEFAULT_ART);

/** Назва модлоадера для інтерфейсу: Fabric, Forge або Vanilla */
function loaderName(s) {
  const type = String(s.loader?.type ?? "vanilla").toLowerCase();
  return { fabric: "Fabric", forge: "Forge", neoforge: "NeoForge", quilt: "Quilt" }[type] ?? "Vanilla";
}

function select(id, keepMessage = false) {
  if (busy) return;
  selected = id;
  const s = servers.find((x) => x.id === id);
  for (const el of document.querySelectorAll(".server-item")) el.classList.toggle("active", el.dataset.id === id);
  setBackground(artFor(s.id));
  season.setServer(s.id);
  $("srv-name").textContent = s.name;
  $("srv-desc").textContent = s.description ?? "";
  $("srv-version").textContent = s.minecraft;
  $("srv-loader").textContent = loaderName(s);
  const state = $("srv-state");
  const st = s.maintenance ? "maint" : s.status?.up ? "up" : "down";
  state.className = `state ${st}`;
  state.textContent = t({ maint: "srv.stateMaint", up: "srv.stateUp", down: "srv.stateDown" }[st]);
  state.classList.toggle("hidden", !s.status && !s.maintenance);
  if (!keepMessage) setPlayMessage("");

  // Технічні роботи
  const m = s.maintenance;
  $("srv-maint").classList.toggle("hidden", !m);
  if (m) {
    $("srv-maint-text").textContent = m.message || t("maint.default");
    $("srv-maint-admin").classList.toggle("hidden", !m.canJoin);
  }
  const closed = !!m && !m.canJoin;
  $("btn-play").disabled = closed || gameRunning;
  $("btn-play-text").textContent = gameRunning ? t("play.running") : closed ? t("play.maintenance") : t("play.button");

  renderPlayers(s);
}

/** Хто зараз на сервері: кілька облич і число (усі ніки — у підказці) */
function renderPlayers(s) {
  const box = $("srv-players");
  const st = s.status;
  box.classList.toggle("hidden", !st || !st.up || !!s.maintenance);
  if (!st || !st.up) return;
  $("srv-players-title").textContent = st.online ? t("srv.playing", { n: st.online }) : t("srv.empty");
  box.title = st.players.map((p) => p.name).join(", ");
  const faces = $("srv-faces");
  faces.innerHTML = "";
  for (const p of st.players.slice(0, 5)) {
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 32;
    faces.append(c);
    const fallback = defaultSkins[p.skin?.slim ? "slim" : "classic"];
    if (p.skin?.dataUrl) loadImage(p.skin.dataUrl).then((img) => drawFace(c, img ?? fallback, p.name));
    else drawFace(c, fallback, p.name);
  }
}

// ── Новина під описом сервера (посилання на статтю на сайті) ────────────────

async function loadNews() {
  let n = null;
  try {
    n = await api.getNews();
  } catch {
    /* новин немає — рядок просто не показуємо */
  }
  const ok = n && n.title && /^https:\/\//.test(n.url ?? "");
  $("news").classList.toggle("hidden", !ok);
  if (!ok) return;
  $("news-link").textContent = n.title;
  $("news-link").href = n.url;
}

/** Повідомлення під кнопкою «Грати»: помилка (червоне) або успіх (зелене) */
function setPlayMessage(text, ok = false) {
  $("play-error").textContent = text;
  $("play-error").className = ok ? "ok" : "error";
}

// ── Гра ────────────────────────────────────────────────────────────────────

function setBusy(v) {
  busy = v;
  $("btn-play").disabled = v;
  $("btn-logout").disabled = v || gameRunning;
  $("btn-server-settings").disabled = v;
  $("progress").classList.toggle("hidden", !v);
  $("btn-play").classList.toggle("loading", v);
  if (v) {
    $("progress-stage").textContent = "";
    $("progress-count").textContent = "";
    $("progress-fill").style.width = "0%";
    $("btn-play").style.setProperty("--p", "0%");
  }
  if (!v && selected) select(selected, true); // повернути кнопку «Грати» (або «Техроботи»)
}

$("btn-play").addEventListener("click", async () => {
  if (!selected || busy) return;
  setBusy(true);
  busyKey = "play.launching";
  $("btn-play-text").textContent = t(busyKey);
  setPlayMessage("");
  let r;
  try {
    r = await api.play(selected);
  } catch (err) {
    r = { ok: false, error: { code: "unknown", message: errText(err), detail: "" } };
  }
  if (!r.ok) {
    setBusy(false);
    showError(t("errm.title"), r.error);
  }
});

/** «Перевірити файли» */
async function verifyFiles() {
  if (!selected || busy || gameRunning) return;
  closeAlert();
  $("srv-settings").classList.add("hidden");
  setBusy(true);
  busyKey = "verify.running";
  $("btn-play-text").textContent = t(busyKey);
  setPlayMessage("");
  let r;
  try {
    r = await api.verifyFiles(selected);
  } catch (err) {
    r = { ok: false, error: { code: "unknown", message: errText(err), detail: "" } };
  }
  setBusy(false);
  if (r.ok) setPlayMessage(r.fixed ? t("verify.fixed", { n: r.fixed }) : t("verify.ok"), true);
  else showError(t("errm.verifyTitle"), r.error);
}

// ── Вікно з повідомленням (помилка, збій гри) ──────────────────────────────

function closeAlert() {
  $("alert").classList.add("hidden");
}

/** opts: { title, text, hint, detail, buttons: [{ label, cls, action }] } */
function showAlert(opts) {
  $("alert-title").textContent = opts.title;
  $("alert-text").textContent = opts.text ?? "";
  $("alert-hint").textContent = opts.hint ?? "";
  $("alert-details").classList.toggle("hidden", !opts.detail);
  $("alert-details").open = false;
  $("alert-detail").textContent = opts.detail ?? "";
  const box = $("alert-buttons");
  box.innerHTML = "";
  for (const b of [...(opts.buttons ?? []), { label: t("common.close"), cls: "gray", action: closeAlert }]) {
    const el = document.createElement("button");
    el.className = `btn small-btn ${b.cls ?? "gray"}`;
    el.textContent = b.label;
    el.addEventListener("click", b.action);
    box.append(el);
  }
  $("alert").classList.remove("hidden");
}

/** Помилка запуску: простий текст + кнопки, які можуть допомогти */
function showError(title, e) {
  const buttons = [];
  if (["corrupt", "java", "unknown", "unavailable"].includes(e.code)) {
    buttons.push({ label: t("errm.verify"), cls: "play-mini", action: verifyFiles });
  }
  if (e.code === "auth") {
    buttons.push({ label: t("errm.relogin"), cls: "play-mini", action: async () => {
      closeAlert();
      await api.logout();
      show("login");
    } });
  }
  if (e.code !== "maintenance" && e.code !== "busy") {
    buttons.push({ label: t("errm.openLog"), action: () => api.openLog("launcher") });
  }
  showAlert({ title, text: e.message, detail: e.detail, buttons });
  if (e.code === "maintenance") loadServers();
}

$("btn-alert-close").addEventListener("click", closeAlert);
$("alert").addEventListener("click", (e) => {
  if (e.target.id === "alert") closeAlert();
});


const MB = 1024 * 1024;
const mb = (bytes) => (bytes / MB).toFixed(bytes >= 100 * MB ? 0 : 1);

api.onProgress(({ stage, done, total, checking, bytes, totalBytes, speed }) => {
  $("progress-stage").textContent = stage;
  let text = "";
  let part = null;
  if (checking && total) {
    text = t("progress.check", { done, total });
    part = done / total;
  } else if (totalBytes) {
    text = t("progress.mb", { done: mb(bytes), total: mb(totalBytes) });
    if (speed) text += ` · ${t("progress.speed", { speed: (speed / MB).toFixed(1) })}`;
    part = bytes / totalBytes;
  } else if (total) {
    text = `${done} / ${total}`;
    part = done / total;
  }
  $("progress-count").textContent = text;
  if (part !== null) {
    const pct = `${Math.min(100, Math.round(part * 100))}%`;
    $("progress-fill").style.width = pct;
    $("btn-play").style.setProperty("--p", pct);
  }
});

// Гра запустилась — лаунчер знову доступний (профіль, скін, налаштування), лише без другого запуску
api.onStarted(({ serverId } = {}) => {
  gameRunning = true;
  setBusy(false);
  // Портал у світ сервера, поки запускається Minecraft (за кілька секунд лаунчер сховається сам)
  const s = servers.find((x) => x.id === (serverId ?? selected));
  portal.open(s?.name ?? "");
});

api.onExited(({ code, serverId, crash }) => {
  portal.close();
  gameRunning = false;
  setBusy(false);
  loadProfile();
  loadServers();
  if (!crash) return;
  const buttons = [];
  if (crash.hint === "mods" || crash.hint === "generic") {
    buttons.push({ label: t("errm.verify"), cls: "play-mini", action: verifyFiles });
  }
  buttons.push({ label: t("crash.gameLog"), action: () => api.openLog("game", serverId) });
  if (crash.hasReport) buttons.push({ label: t("crash.report"), action: () => api.openLog("crash", serverId) });
  showAlert({ title: t("crash.title"), text: t(`crash.${crash.hint}`), hint: t("crash.code", { code }), buttons });
});

// ── Профіль ────────────────────────────────────────────────────────────────

async function loadProfile() {
  try {
    await setProfile(await api.getProfile());
  } catch {
    /* не критично — спробуємо пізніше */
  }
}

/** Завантажити Стіва й Алекс із файлів гри (з'являються після першого запуску гри) */
async function loadDefaultSkins() {
  if (defaultSkins.classic && defaultSkins.slim) return;
  try {
    const d = await api.getDefaultSkins();
    defaultSkins = { classic: await loadImage(d.classic), slim: await loadImage(d.slim) };
  } catch {
    /* гру ще не встановлено */
  }
}

/** Яка модель зараз: зі скіна гравця, а без скіна — вибрана перемикачем */
const currentModel = () => profile?.skin?.model ?? selectedModel();

/** Скін для показу: свій, а якщо немає — Стів (класична) чи Алекс (тонка) */
const shownSkin = () => skinImg ?? defaultSkins[currentModel()] ?? null;

async function setProfile(p) {
  profile = p;
  skinImg = await loadImage(p.skin?.dataUrl);
  await loadDefaultSkins();
  drawFace($("user-face"), shownSkin(), p.nickname);
  renderProfile();
}

function renderProfile() {
  const p = profile;
  if (!p) return;
  if (p.skin) for (const r of document.querySelectorAll('input[name="model"]')) r.checked = r.value === p.skin.model;
  drawFace($("profile-face"), shownSkin(), p.nickname);
  viewer?.setSkin(shownSkin(), currentModel() === "slim");
  // Немає ні свого скіна, ні файлів гри зі Стівом/Алекс — підказуємо, коли вони з'являться
  $("skin-defaults-hint").classList.toggle("hidden", !!shownSkin());
  $("p-nick").textContent = p.nickname;

  const status = $("p-status");
  status.textContent = p.status === "banned" ? t("profile.banned") : t("profile.active");
  status.className = `badge ${p.status === "banned" ? "red" : "green"}`;

  const presence = $("p-presence");
  presence.classList.toggle("online", !!p.onlineOn);
  presence.textContent = p.onlineOn
    ? t("profile.playingNow", { server: p.onlineOn.name })
    : p.lastSeen ? t("profile.lastSeen", { date: fmtDate(p.lastSeen, true) }) : t("profile.neverPlayed");

  $("p-discord").textContent = p.discordName;
  $("p-registered").textContent = fmtDate(p.registeredAt);
  $("p-total").textContent = fmtDuration(p.totalSeconds);

  const tbody = $("p-playtime");
  tbody.innerHTML = "";
  if (!p.playtime.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 3;
    td.className = "muted";
    td.textContent = t("profile.empty");
    tr.append(td);
    tbody.append(tr);
  }
  for (const r of p.playtime) {
    const tr = document.createElement("tr");
    for (const text of [r.serverName, fmtDuration(r.seconds), fmtDate(r.lastSeen, true)]) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }

  $("btn-skin-reset").classList.toggle("hidden", !p.skin);
}

$("btn-profile").addEventListener("click", () => {
  $("skin-msg").textContent = "";
  $("profile").classList.remove("hidden");
  viewer ??= createSkinViewer($("profile-body"));
  viewer.wake?.();
  renderProfile();
  loadProfile();
});
$("btn-profile-close").addEventListener("click", () => $("profile").classList.add("hidden"));
$("profile").addEventListener("click", (e) => {
  if (e.target.id === "profile") $("profile").classList.add("hidden");
});

const selectedModel = () => document.querySelector('input[name="model"]:checked')?.value ?? "classic";

$("btn-skin-upload").addEventListener("click", () => $("skin-file").click());

$("skin-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const msg = $("skin-msg");
  if (file.size > 64 * 1024) {
    msg.textContent = t("err.tooBig");
    return;
  }
  msg.textContent = t("profile.uploading");
  try {
    await setProfile(await api.uploadSkin(new Uint8Array(await file.arrayBuffer()), selectedModel()));
    msg.textContent = "";
  } catch (err) {
    msg.textContent = errText(err);
  }
});

// Змінити модель (класична/тонка) для вже завантаженого скіна: перевідправляємо той самий файл
for (const r of document.querySelectorAll('input[name="model"]')) {
  r.addEventListener("change", async () => {
    if (!profile?.skin?.dataUrl) {
      // Свого скіна немає — просто показуємо Стіва або Алекс
      drawFace($("profile-face"), shownSkin(), profile?.nickname);
      drawFace($("user-face"), shownSkin(), profile?.nickname);
      viewer?.setSkin(shownSkin(), selectedModel() === "slim");
      return;
    }
    const bytes = Uint8Array.from(atob(profile.skin.dataUrl.split(",")[1]), (c) => c.charCodeAt(0));
    try {
      await setProfile(await api.uploadSkin(bytes, selectedModel()));
    } catch (err) {
      $("skin-msg").textContent = errText(err);
    }
  });
}

$("btn-skin-reset").addEventListener("click", async () => {
  try {
    await setProfile(await api.resetSkin());
  } catch (err) {
    $("skin-msg").textContent = errText(err);
  }
});

// ── Налаштування ───────────────────────────────────────────────────────────

const PRESETS = ["1280x720", "1366x768", "1600x900", "1920x1080", "2560x1440"];
const gb = (mb) => `${(mb / 1024).toFixed(1)} ${t("common.gb")}`;

/** Позначити вибрану кнопку в групі (Авто / Дискретна / Вбудована, мови) */
function setSeg(group, value) {
  for (const b of group.querySelectorAll("button")) {
    const on = b.dataset.value === value;
    b.classList.toggle("on", on);
    b.setAttribute("aria-checked", String(on));
  }
}

function renderSettings(s) {
  $("app-version").textContent = t("settings.version", { version: s.appVersion });
  // Розмір вікна
  const key = s.window ? `${s.window.width}x${s.window.height}` : "default";
  $("res").value = !s.window ? "default" : PRESETS.includes(key) ? key : "custom";
  $("res-custom").classList.toggle("hidden", $("res").value !== "custom");
  $("res-w").value = s.window?.width ?? 1280;
  $("res-h").value = s.window?.height ?? 720;
  $("fullscreen").checked = s.fullscreen;
  $("res").disabled = s.fullscreen;

  // Відеокарта (на macOS система вирішує сама — ховаємо)
  $("gpu-field").classList.toggle("hidden", s.platform === "darwin");
  setSeg($("gpu"), s.gpu);

  // Папка гри
  $("game-dir").textContent = s.gameDirPath;
  $("game-dir").parentElement.title = s.gameDirPath;
  $("game-dir-warn").classList.toggle("hidden", /^[\x20-\x7e]*$/.test(s.gameDirPath));
  $("btn-dir-default").classList.toggle("hidden", !s.gameDir);

  // Мова
  const lang = $("lang");
  lang.innerHTML = "";
  // Порядок: українська, англійська, білоруська (нові мови — в кінці)
  const order = ["uk", "en", "be"];
  const rank = (code) => (order.includes(code) ? order.indexOf(code) : order.length);
  const langs = Object.entries(s.languages).sort(([a], [b]) => rank(a) - rank(b));
  for (const [code, name] of langs) {
    const b = document.createElement("button");
    b.dataset.value = code;
    b.textContent = name;
    b.setAttribute("role", "radio");
    lang.append(b);
  }
  setSeg(lang, s.language);
}

/** Зберегти одне чи кілька налаштувань */
async function save(patch) {
  renderSettings(await api.setSettings(patch));
}

function currentWindow() {
  const v = $("res").value;
  if (v === "default") return null;
  if (v === "custom") return { width: Number($("res-w").value), height: Number($("res-h").value) };
  const [width, height] = v.split("x").map(Number);
  return { width, height };
}

$("nav-settings").addEventListener("click", async () => {
  $("game-dir-error").textContent = "";
  renderSettings(await api.getSettings());
  showPage("settings");
});

$("res").addEventListener("change", () => {
  $("res-custom").classList.toggle("hidden", $("res").value !== "custom");
  save({ window: currentWindow() });
});
$("res-w").addEventListener("change", () => save({ window: currentWindow() }));
$("res-h").addEventListener("change", () => save({ window: currentWindow() }));
$("fullscreen").addEventListener("change", (e) => save({ fullscreen: e.target.checked }));
$("gpu").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b && !b.classList.contains("on")) save({ gpu: b.dataset.value });
});

// Зміна мови — без перезавантаження: новий словник і всі написи переписуються на місці
$("lang").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b || b.classList.contains("on")) return;
  const s = await api.setSettings({ language: b.dataset.value });
  await initI18n(); // написи зі сторінки (data-i18n)
  renderSettings(s);
  // Написи, які складає код: стан сервера, кнопка «Грати», «{n} грають», профіль
  if (busy) $("btn-play-text").textContent = t(busyKey);
  else loadServers(true);
  renderProfile();
  loadNews(); // заголовок новини — мовою лаунчера
  showUpdate(await api.getUpdateStatus());
});

$("btn-dir-open").addEventListener("click", () => api.openGameDir());

async function changeDir(mode) {
  $("game-dir-error").textContent = "";
  for (const b of ["btn-dir-change", "btn-dir-default", "nav-home"]) $(b).disabled = true;
  try {
    renderSettings(await api.changeGameDir(mode));
  } catch (err) {
    $("game-dir-error").textContent = errText(err);
  } finally {
    for (const b of ["btn-dir-change", "btn-dir-default", "nav-home"]) $(b).disabled = false;
  }
}
$("btn-dir-change").addEventListener("click", () => changeDir("choose"));
$("btn-dir-default").addEventListener("click", () => changeDir("default"));
api.onMoving((moving) => $("game-dir-moving").classList.toggle("hidden", !moving));

// ── Налаштування сервера ───────────────────────────────────────────────────

let srvData = null;

/** "1.2 ГБ" / "350 МБ" */
function fmtBytes(bytes) {
  const mb = bytes / 1024 / 1024;
  return mb >= 1024 ? gb(mb) : `${Math.max(1, Math.round(mb))} ${t("common.mb")}`;
}

/** "8 ГБ" або "6.5 ГБ" — для повзунка пам'яті */
function gbShort(mb) {
  const v = Math.round((mb / 1024) * 10) / 10;
  return `${Number.isInteger(v) ? v : v.toFixed(1)} ${t("common.gb")}`;
}

/** Повзунок пам'яті: велике число праворуч і латунна заливка до повзунка */
function showMem(mb) {
  const s = $("srv-mem");
  const min = Number(s.min);
  const max = Number(s.max);
  $("srv-mem-value").textContent = gbShort(mb);
  s.style.setProperty("--fill", `${((mb - min) / Math.max(1, max - min)) * 100}%`);
}

function renderServerSettings(d) {
  srvData = d;
  const slider = $("srv-mem");
  const min = 1024;
  const max = Math.max(2048, Math.floor((d.totalMemoryMb - 1024) / 512) * 512);
  slider.min = String(min);
  slider.max = String(max);
  // Гравець ще не вибирав — повзунок стоїть на тому, скільки задано для сервера
  const mb = Math.min(max, Math.max(min, d.memoryMb || d.recommendedMb));
  slider.value = String(mb);
  showMem(mb);
  $("srv-mem-min").textContent = gbShort(min);
  $("srv-mem-max").textContent = t("srv.memMax", { max: gbShort(max), total: Math.round(d.totalMemoryMb / 1024) });
  $("srv-path").textContent = d.instancePath;
  $("srv-path").parentElement.title = d.instancePath;
  $("srv-size").textContent = d.exists ? t("srv.size", { size: fmtBytes(d.sizeBytes) }) : t("srv.notInstalled");
  $("btn-srv-delete").disabled = !d.exists || busy || gameRunning;
  $("btn-srv-verify").disabled = !d.exists || busy || gameRunning;
}

$("btn-server-settings").addEventListener("click", async () => {
  if (!selected) return;
  const s = servers.find((x) => x.id === selected);
  $("srv-settings-title").textContent = s?.name ?? selected;
  $("srv-msg").textContent = "";
  $("srv-msg").className = "small";
  renderServerSettings(await api.getServerSettings(selected));
  $("srv-settings").classList.remove("hidden");
});

const closeSrv = () => $("srv-settings").classList.add("hidden");
$("btn-srv-close").addEventListener("click", closeSrv);
$("srv-settings").addEventListener("click", (e) => {
  if (e.target.id === "srv-settings") closeSrv();
});

$("srv-mem").addEventListener("input", (e) => showMem(Number(e.target.value)));
$("srv-mem").addEventListener("change", async (e) => {
  const r = await api.setServerSettings(selected, { memoryMb: Number(e.target.value) });
  renderServerSettings({ ...srvData, memoryMb: r.memoryMb });
});

$("btn-srv-open").addEventListener("click", () => selected && api.openFolder(selected));
$("btn-srv-verify").addEventListener("click", verifyFiles);

$("btn-srv-delete").addEventListener("click", async () => {
  const msg = $("srv-msg");
  msg.textContent = "";
  const before = srvData?.exists;
  try {
    const s = servers.find((x) => x.id === selected);
    const d = await api.deleteServerFiles(selected, s?.name ?? selected);
    renderServerSettings(d);
    if (before && !d.exists) {
      msg.textContent = t("srv.deleted");
      msg.className = "small ok";
    }
  } catch (err) {
    msg.textContent = errText(err);
    msg.className = "small error";
  }
});

// ── Оновлення лаунчера ─────────────────────────────────────────────────────

function showUpdate(st) {
  const box = $("update");
  // Оновлення не пройшло перевірку підпису — не встановлюємо, лаунчер працює далі
  if (st?.state === "rejected") {
    $("notice").textContent = t("update.rejected");
    $("notice").classList.remove("hidden");
  }
  if (!st || !["downloading", "verifying", "ready"].includes(st.state)) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const percent = st.state === "downloading" ? st.percent : 100;
  $("update-fill").style.width = `${percent}%`;
  $("update-text").textContent =
    st.state === "ready"
      ? t("update.ready")
      : st.state === "verifying"
        ? t("update.verifying")
        : t("update.downloading", { version: st.version, percent });
}
api.onUpdateStatus(showUpdate);

// ── Поїхали ────────────────────────────────────────────────────────────────

initI18n().then(async () => {
  showUpdate(await api.getUpdateStatus());
  start();
});
