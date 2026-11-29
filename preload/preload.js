// Місток між інтерфейсом і головним процесом.
// Інтерфейс бачить лише ці функції — і нічого більше з комп'ютера.

const { contextBridge, ipcRenderer } = require("electron");

const on = (channel) => (cb) => {
  const handler = (_e, data) => cb(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld("launcher", {
  getSession: () => ipcRenderer.invoke("session:get"),
  login: () => ipcRenderer.invoke("session:login"),
  logout: () => ipcRenderer.invoke("session:logout"),
  getServers: () => ipcRenderer.invoke("servers:list"),
  getProfile: () => ipcRenderer.invoke("profile:get"),
  getDefaultSkins: () => ipcRenderer.invoke("skin:defaults"),
  uploadSkin: (bytes, model) => ipcRenderer.invoke("profile:uploadSkin", bytes, model),
  resetSkin: () => ipcRenderer.invoke("profile:resetSkin"),
  getTranslations: () => ipcRenderer.invoke("i18n:get"),
  getUpdateStatus: () => ipcRenderer.invoke("update:get"),
  onUpdateStatus: on("update:status"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (s) => ipcRenderer.invoke("settings:set", s),
  openGameDir: () => ipcRenderer.invoke("settings:openGameDir"),
  changeGameDir: (mode) => ipcRenderer.invoke("settings:changeGameDir", mode),
  onMoving: on("settings:moving"),
  play: (serverId) => ipcRenderer.invoke("game:play", serverId),
  verifyFiles: (serverId) => ipcRenderer.invoke("game:verify", serverId),
  openLog: (kind, serverId) => ipcRenderer.invoke("logs:open", kind, serverId),
  openFolder: (serverId) => ipcRenderer.invoke("game:openFolder", serverId),
  getServerSettings: (serverId) => ipcRenderer.invoke("server:getSettings", serverId),
  setServerSettings: (serverId, patch) => ipcRenderer.invoke("server:setSettings", serverId, patch),
  deleteServerFiles: (serverId, name) => ipcRenderer.invoke("server:deleteFiles", serverId, name),
  onProgress: on("game:progress"),
  onStarted: on("game:started"),
  onExited: on("game:exited"),
});
