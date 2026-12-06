// Bridge between the interface and the Rust part of the launcher (replaces Electron's preload.js).
// The interface sees only these functions — nothing else from the computer.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;

  const on = (channel) => (cb) => {
    const stop = listen(channel, (e) => cb(e.payload));
    return () => stop.then((f) => f());
  };

  window.launcher = {
    getSession: () => invoke("session_get"),
    login: () => invoke("session_login"),
    logout: () => invoke("session_logout"),
    getServers: () => invoke("servers_list"),
    getProfile: () => invoke("profile_get"),
    getDefaultSkins: () => invoke("skin_defaults"),
    uploadSkin: (bytes, model) => invoke("profile_upload_skin", { bytes: Array.from(bytes), model }),
    resetSkin: () => invoke("profile_reset_skin"),
    getTranslations: () => invoke("i18n_get"),
    getNews: () => invoke("news_latest"),
    getUpdateStatus: () => invoke("update_get"),
    onUpdateStatus: on("update:status"),
    getSettings: () => invoke("settings_get"),
    setSettings: (patch) => invoke("settings_set", { patch }),
    openGameDir: () => invoke("settings_open_game_dir"),
    changeGameDir: (mode) => invoke("settings_change_game_dir", { mode }),
    onMoving: on("settings:moving"),
    play: (serverId) => invoke("game_play", { serverId }),
    verifyFiles: (serverId) => invoke("game_verify", { serverId }),
    openLog: (kind, serverId) => invoke("logs_open", { kind, serverId: serverId ?? null }),
    openFolder: (serverId) => invoke("game_open_folder", { serverId }),
    getServerSettings: (serverId) => invoke("server_get_settings", { serverId }),
    setServerSettings: (serverId, patch) => invoke("server_set_settings", { serverId, patch }),
    deleteServerFiles: (serverId, name) => invoke("server_delete_files", { serverId, name: String(name ?? "") }),
    onProgress: on("game:progress"),
    onStarted: on("game:started"),
    onExited: on("game:exited"),
    minimizeWindow: () => invoke("window_minimize"),
    closeWindow: () => invoke("window_close"),
  };

  // Own title bar: pressing on an empty spot of an element with data-drag moves the window
  document.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.detail > 1) return;
    const el = e.target;
    if (!el.closest || !el.closest("[data-drag]")) return;
    if (el.closest("button, a, input, select, textarea, canvas, label")) return;
    invoke("window_drag");
  });

  // This is a program, not a browser page: no WebView2 menu on right click (Back, Reload, Save as, Print…)
  // and no browser keys that reload, print, save, search or zoom the interface.
  // In text fields the menu stays — for copy and paste.
  document.addEventListener("contextmenu", (e) => {
    if (!(e.target.closest && e.target.closest("input, textarea"))) e.preventDefault();
  });
  const BLOCKED_CTRL = new Set(["r", "p", "s", "f", "g", "u", "j", "h", "o", "+", "=", "-", "0"]);
  const BLOCKED_KEYS = new Set(["f5", "f3", "f7", "browserback", "browserforward", "browserrefresh"]);
  document.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (BLOCKED_KEYS.has(k) || ((e.ctrlKey || e.metaKey) && BLOCKED_CTRL.has(k)) || (e.altKey && (k === "arrowleft" || k === "arrowright"))) {
      e.preventDefault();
    }
  });
  // Ctrl + mouse wheel would zoom the whole interface
  document.addEventListener("wheel", (e) => e.ctrlKey && e.preventDefault(), { passive: false });
  // Side "back / forward" mouse buttons
  document.addEventListener("mouseup", (e) => (e.button === 3 || e.button === 4) && e.preventDefault());

  // Links to websites open in the normal browser, not inside the launcher
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (a && /^https:\/\//.test(a.href)) {
      e.preventDefault();
      invoke("open_external", { url: a.href });
    }
  });
})();
