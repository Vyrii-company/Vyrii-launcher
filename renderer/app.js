// Логіка інтерфейсу лаунчера.
// window.launcher — функції з preload.js (вхід, сервери, запуск гри).
// t("ключ") — переклад (див. i18n.js і src/main/i18n.ts).

const $ = (id) => document.getElementById(id);
const api = window.launcher;

let servers = [];
let selected = null;
let busy = false;
/** Гра запущена: лаунчером можна користуватися, але другу гру запустити не можна */
let gameRunning = false;
let profile = null;
let skinImg = null;
let viewer = null; // 3D-перегляд скіна (створюється при першому відкритті профілю)
let defaultSkins = { classic: null, slim: null }; // Стів і Алекс із файлів гри (поки гравець не має свого скіна)

/** Прибрати технічний префікс Electron з тексту помилки */
const errText = (err) =>
  String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

function show(screen) {
  for (const s of ["loading", "login", "main"]) $(`screen-${s}`).classList.toggle("hidden", s !== screen);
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

async function start() {
  show("loading");
  $("loading-text").textContent = t("loading.connecting");
  try {
    const session = await api.getSession();
    if (session) await openMain(session);
    else show("login");
  } catch (err) {
    $("loading-text").textContent = t("loading.failed", { error: errText(err) });
    setTimeout(start, 5000);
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

async function openMain(session) {
  $("user-nick").textContent = session.profile.name;
  $("user-discord").textContent = session.user.discordName;
  drawFace($("user-face"), null, session.profile.name);
  show("main");
  loadProfile();
  await loadServers();
}

async function loadServers() {
  const list = $("server-list");
  try {
    servers = await api.getServers();
  } catch (err) {
    list.textContent = t("servers.loadFailed", { error: errText(err) });
    return;
  }
  list.innerHTML = "";
  for (const s of servers) {
    const el = document.createElement("div");
    el.className = "server-item";
    el.dataset.id = s.id;
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = s.name;
    const ver = document.createElement("div");
    ver.className = "muted small";
    ver.textContent = `${s.minecraft} · ${loaderName(s)}`;
    el.append(name, ver);
    if (s.maintenance) {
      const st = document.createElement("div");
      st.className = "srv-status maint-st";
      st.textContent = t("servers.maintenance");
      el.append(st);
    } else if (s.status) {
      const st = document.createElement("div");
      st.className = `srv-status ${s.status.up ? "up" : "down"}`;
      st.textContent = !s.status.up
        ? t("servers.offline")
        : s.status.max
          ? t("servers.onlineMax", { n: s.status.online, max: s.status.max })
          : t("servers.online", { n: s.status.online });
      el.append(st);
    }
    el.addEventListener("click", () => select(s.id));
    list.append(el);
  }
  if (servers.length) select(selected && servers.some((s) => s.id === selected) ? selected : servers[0].id, true);
}

// Оновлюємо список (онлайн, техроботи) кожні 30 секунд, поки лаунчер відкритий і не зайнятий
setInterval(() => {
  if (!busy && !document.hidden && !$("screen-main").classList.contains("hidden")) loadServers();
}, 30_000);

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
  $("srv-name").textContent = s.name;
  $("srv-desc").textContent = s.description ?? "";
  $("srv-version").textContent = `Minecraft ${s.minecraft}`;
  $("srv-loader").textContent = loaderName(s);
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
  $("btn-play").textContent = gameRunning ? t("play.running") : closed ? t("play.maintenance") : t("play.button");

  renderPlayers(s);
}

/** Обличчя гравців, які зараз на сервері */
function renderPlayers(s) {
  const box = $("srv-players");
  const st = s.status;
  box.classList.toggle("hidden", !st || !st.up || !!s.maintenance);
  if (!st || !st.up) return;
  $("srv-players-title").textContent = st.online ? t("srv.players", { n: st.online }) : t("srv.nobody");
  const faces = $("srv-faces");
  faces.innerHTML = "";
  const MAX = 24;
  for (const p of st.players.slice(0, MAX)) {
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 32;
    c.title = p.name;
    faces.append(c);
    const fallback = defaultSkins[p.skin?.slim ? "slim" : "classic"];
    if (p.skin?.dataUrl) loadImage(p.skin.dataUrl).then((img) => drawFace(c, img ?? fallback, p.name));
    else drawFace(c, fallback, p.name);
  }
  if (st.online > MAX) {
    const more = document.createElement("span");
    more.className = "more";
    more.textContent = t("srv.more", { n: st.online - MAX });
    faces.append(more);
  }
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
  if (v) {
    $("progress-stage").textContent = "";
    $("progress-count").textContent = "";
    $("progress-fill").style.width = "0%";
  }
  if (!v && selected) select(selected, true); // повернути кнопку «Грати» (або «Техроботи»)
}

$("btn-play").addEventListener("click", async () => {
  if (!selected || busy) return;
  setBusy(true);
  $("btn-play").textContent = t("play.launching");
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
  $("btn-play").textContent = t("verify.running");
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
  if (part !== null) $("progress-fill").style.width = `${Math.min(100, Math.round(part * 100))}%`;
});

// Гра запустилась — лаунчер знову доступний (профіль, скін, налаштування), лише без другого запуску
api.onStarted(() => {
  gameRunning = true;
  setBusy(false);
});

api.onExited(({ code, serverId, crash }) => {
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
  $("gpu").value = s.gpu;

  // Папка гри
  $("game-dir").textContent = s.gameDirPath;
  $("game-dir").title = s.gameDirPath;
  $("game-dir-warn").classList.toggle("hidden", /^[\x20-\x7e]*$/.test(s.gameDirPath));
  $("btn-dir-default").classList.toggle("hidden", !s.gameDir);

  // Мова
  const lang = $("lang");
  lang.innerHTML = "";
  for (const [code, name] of Object.entries(s.languages)) {
    const o = document.createElement("option");
    o.value = code;
    o.textContent = name;
    lang.append(o);
  }
  lang.value = s.language;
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

$("btn-settings").addEventListener("click", async () => {
  $("game-dir-error").textContent = "";
  renderSettings(await api.getSettings());
  $("settings").classList.remove("hidden");
});

const closeSettings = () => $("settings").classList.add("hidden");
$("btn-settings-close").addEventListener("click", closeSettings);
$("btn-settings-done").addEventListener("click", closeSettings);
$("settings").addEventListener("click", (e) => {
  if (e.target.id === "settings") closeSettings();
});

$("res").addEventListener("change", () => {
  $("res-custom").classList.toggle("hidden", $("res").value !== "custom");
  save({ window: currentWindow() });
});
$("res-w").addEventListener("change", () => save({ window: currentWindow() }));
$("res-h").addEventListener("change", () => save({ window: currentWindow() }));
$("fullscreen").addEventListener("change", (e) => save({ fullscreen: e.target.checked }));
$("gpu").addEventListener("change", (e) => save({ gpu: e.target.value }));

$("lang").addEventListener("change", async (e) => {
  await api.setSettings({ language: e.target.value });
  location.reload(); // перезавантажуємо інтерфейс новою мовою (вхід зберігається)
});

$("btn-dir-open").addEventListener("click", () => api.openGameDir());

async function changeDir(mode) {
  $("game-dir-error").textContent = "";
  for (const b of ["btn-dir-change", "btn-dir-default", "btn-settings-done"]) $(b).disabled = true;
  try {
    renderSettings(await api.changeGameDir(mode));
  } catch (err) {
    $("game-dir-error").textContent = errText(err);
  } finally {
    for (const b of ["btn-dir-change", "btn-dir-default", "btn-settings-done"]) $(b).disabled = false;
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

const srvMemText = (mb) => (mb === 0 ? t("srv.memoryAuto", { value: gb(srvData.recommendedMb) }) : gb(mb));

function renderServerSettings(d) {
  srvData = d;
  const slider = $("srv-mem");
  slider.max = String(Math.max(2048, Math.floor((d.totalMemoryMb - 1024) / 512) * 512));
  slider.value = String(d.memoryMb);
  $("srv-mem-value").textContent = srvMemText(d.memoryMb);
  $("srv-path").textContent = d.instancePath;
  $("srv-path").title = d.instancePath;
  $("srv-size").textContent = d.exists ? t("srv.size", { size: fmtBytes(d.sizeBytes) }) : t("srv.notInstalled");
  $("btn-srv-delete").disabled = !d.exists || busy || gameRunning;
  $("btn-srv-verify").disabled = !d.exists || busy || gameRunning;
}

$("btn-server-settings").addEventListener("click", async () => {
  if (!selected) return;
  const s = servers.find((x) => x.id === selected);
  $("srv-settings-title").textContent = t("srv.title", { name: s?.name ?? selected });
  $("srv-msg").textContent = "";
  $("srv-msg").className = "small";
  renderServerSettings(await api.getServerSettings(selected));
  $("srv-settings").classList.remove("hidden");
});

const closeSrv = () => $("srv-settings").classList.add("hidden");
$("btn-srv-close").addEventListener("click", closeSrv);
$("btn-srv-done").addEventListener("click", closeSrv);
$("srv-settings").addEventListener("click", (e) => {
  if (e.target.id === "srv-settings") closeSrv();
});

$("srv-mem").addEventListener("input", (e) => {
  $("srv-mem-value").textContent = srvMemText(Number(e.target.value));
});
$("srv-mem").addEventListener("change", async (e) => {
  renderServerSettings(await api.setServerSettings(selected, { memoryMb: Number(e.target.value) }));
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
