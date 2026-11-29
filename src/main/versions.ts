// Розбір описів версій Minecraft (version.json) — правила, бібліотеки, аргументи запуску.
// Тут немає завантажень, лише логіка, тому цей файл легко перевіряти.

export interface Rule {
  action: "allow" | "disallow";
  os?: { name?: string; arch?: string };
  features?: Record<string, boolean>;
}
export type Arg = string | { rules?: Rule[]; value: string | string[] };

export interface Artifact { path: string; url: string; sha1: string; size: number }
export interface Library {
  name: string;
  url?: string;
  sha1?: string;
  size?: number;
  downloads?: { artifact?: Artifact; classifiers?: Record<string, Artifact> };
  rules?: Rule[];
  /** Старий формат (до 1.19): нативні частини для кожної ОС, напр. { windows: "natives-windows" } */
  natives?: Record<string, string>;
  /** Що НЕ розпаковувати з нативного архіву (зазвичай "META-INF/") */
  extract?: { exclude?: string[] };
}

export interface VersionJson {
  id: string;
  type?: string;
  mainClass: string;
  inheritsFrom?: string;
  arguments?: { game?: Arg[]; jvm?: Arg[] };
  minecraftArguments?: string;
  libraries: Library[];
  downloads?: { client?: { url: string; sha1: string; size: number } };
  assetIndex?: { id: string; url: string; sha1: string; size: number };
  javaVersion?: { component: string; majorVersion: number };
  /** Для Forge з нашого бекенду */
  forge?: { minecraft: string; version: string };
}

export const OS_NAME = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "osx" : "linux";

/** Додаткові можливості запуску, які ми вмикаємо (напр. свій розмір вікна) */
export type Features = Record<string, boolean>;

/** Чи підходить правило для цього комп'ютера і вибраних можливостей. */
export function rulesAllow(rules?: Rule[], features: Features = {}): boolean {
  if (!rules || rules.length === 0) return true;
  let allowed = false;
  for (const r of rules) {
    if (r.features && !Object.entries(r.features).every(([k, v]) => (features[k] ?? false) === v)) continue;
    if (r.os?.name && r.os.name !== OS_NAME) continue;
    if (r.os?.arch && r.os.arch === "x86" && process.arch !== "ia32") continue;
    allowed = r.action === "allow";
  }
  return allowed;
}

/** Розгорнути список аргументів, відкинувши ті, що не підходять за правилами. */
export function flattenArgs(args?: Arg[], features: Features = {}): string[] {
  const out: string[] = [];
  for (const a of args ?? []) {
    if (typeof a === "string") out.push(a);
    else if (rulesAllow(a.rules, features)) out.push(...(Array.isArray(a.value) ? a.value : [a.value]));
  }
  return out;
}

/** Підставити змінні виду ${auth_player_name} */
export function substitute(args: string[], vars: Record<string, string>): string[] {
  return args.map((s) => s.replace(/\$\{([^}]+)\}/g, (m, k: string) => (k in vars ? vars[k] : m)));
}

const libKey = (name: string) => {
  const [g, a, , c] = name.split("@")[0].split(":");
  return `${g}:${a}${c ? `:${c}` : ""}`;
};

/** Об'єднати опис модлоадера (напр. Fabric) з описом ванільної версії, від якої він «успадковується». */
export function mergeVersions(child: VersionJson, parent: VersionJson): VersionJson {
  const childKeys = new Set(child.libraries.map((l) => libKey(l.name)));
  return {
    ...parent,
    id: child.id,
    mainClass: child.mainClass ?? parent.mainClass,
    // Старі модлоадери (Forge 1.7.10) задають увесь рядок аргументів гри самі
    minecraftArguments: child.minecraftArguments ?? parent.minecraftArguments,
    forge: child.forge ?? parent.forge,
    arguments:
      parent.arguments || child.arguments
        ? {
            game: [...(parent.arguments?.game ?? []), ...(child.arguments?.game ?? [])],
            jvm: [...(parent.arguments?.jvm ?? []), ...(child.arguments?.jvm ?? [])],
          }
        : undefined,
    libraries: [...child.libraries, ...parent.libraries.filter((l) => !childKeys.has(libKey(l.name)))],
  };
}

/** Аргументи, щоб гра одразу підключилась до сервера. */
export function connectArgs(mcVersion: string, address?: string): string[] {
  if (!address) return [];
  const minor = Number(mcVersion.split(".")[1] ?? 0);
  if (minor >= 20) return ["--quickPlayMultiplayer", address];
  const [host, port = "25565"] = address.split(":");
  return ["--server", host, "--port", port];
}

/** Номер «малої» версії Minecraft: "1.7.10" → 7, "1.21.1" → 21 */
export const minorVersion = (mc: string) => Number(mc.split(".")[1] ?? 0);

/** Код мови для options.txt: до 1.11 він пишеться як "uk_UA", новіші — "uk_ua" */
export function langCode(mc: string, code: string): string {
  return minorVersion(mc) < 11 ? code.replace(/_([a-z]+)$/i, (_m, region: string) => `_${region.toUpperCase()}`) : code;
}

/** Яку нативну частину бібліотеки брати на цьому комп'ютері (старий формат) */
export function nativeClassifier(lib: Library): string | null {
  const c = lib.natives?.[OS_NAME];
  return c ? c.replace("${arch}", process.arch === "ia32" ? "32" : "64") : null;
}
