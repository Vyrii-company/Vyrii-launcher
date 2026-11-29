// Вибір відеокарти для гри (корисно для ноутбуків з двома відеокартами).
//
// Windows: записуємо налаштування в той самий розділ реєстру, що й «Параметри → Дисплей → Графіка»
//   (HKEY_CURRENT_USER\Software\Microsoft\DirectX\UserGpuPreferences) — лише для Java нашої гри.
//   Це налаштування поточного користувача, прав адміністратора не треба.
// Linux: вмикаємо дискретну відеокарту змінними середовища (PRIME).
// macOS: система вирішує сама.

import { execFile } from "node:child_process";
import type { GpuPreference } from "./settings";

const REG_KEY = "HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences";

/** Застосувати вибір відеокарти. Повертає додаткові змінні середовища для запуску гри. */
export async function applyGpuPreference(javaPath: string, pref: GpuPreference): Promise<Record<string, string>> {
  if (process.platform === "win32") {
    // 0 = вирішує Windows, 1 = енергозбереження (вбудована), 2 = продуктивність (дискретна)
    const value = pref === "high" ? 2 : pref === "low" ? 1 : 0;
    await new Promise<void>((resolve) => {
      execFile(
        "reg",
        ["add", REG_KEY, "/v", javaPath, "/t", "REG_SZ", "/d", `GpuPreference=${value};`, "/f"],
        { windowsHide: true },
        () => resolve() // якщо не вдалося — не страшно, гра просто запуститься як завжди
      );
    });
    return {};
  }
  if (process.platform === "linux" && pref === "high") {
    return { DRI_PRIME: "1", __NV_PRIME_RENDER_OFFLOAD: "1" };
  }
  return {};
}
