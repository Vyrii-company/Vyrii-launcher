<p align="center">
  <img src="src-tauri/icons/icon.png" width="96" alt="Vyrii">
</p>

<h1 align="center">Лаунчер Vyrii</h1>

<p align="center">
  Лаунчер мережі модових Minecraft-серверів <a href="https://vyrii.net">Vyrii</a>.<br>
  <a href="https://vyrii.net/download"><b>Завантажити</b></a> · <a href="https://vyrii.net">Сайт</a> · <a href="https://discord.gg/khBwPSv6GD">Discord</a>
</p>

<p align="center"><a href="#english">English below</a></p>

---

## Що він уміє

- **Вхід через Discord.** Без паролів: лаунчер відкриває сайт, ти підтверджуєш вхід, і все.
- **Усе ставить сам.** Minecraft, модлоадер (Vanilla, Fabric, Forge 1.7.10), моди, конфіги та потрібну Java.
- **Перевірка файлів.** Кожен файл звіряється за контрольною сумою; кнопка «Перевірити файли» перекачує зіпсовані.
- **Сервер одразу в списку.** Адреса сервера сама з'являється в «Мережевій грі».
- **Підписані оновлення.** Лаунчер оновлюється сам і встановлює лише оновлення з правильним цифровим підписом (ed25519).
- **Статус у Discord.** Друзі бачать, на якому сервері ти граєш.
- **Мови:** українська, англійська, білоруська.
- **Легкий.** Інсталятор близько 3 МБ: вікно малює вбудований у Windows WebView2.

## Безпека

Вся перевірка входу відбувається на сервері, тож відкритий код лаунчера нічого не послаблює.

- **Секретний ключ.** Ключ, яким підписуються оновлення, **не** зберігається в цьому репозиторії. Тут лише відкритий ключ (`src-tauri/update-key.pem`), за яким лаунчер перевіряє підпис.
- **Звідки качати.** Завантажуй лаунчер лише з [vyrii.net](https://vyrii.net/download).
- **Вразливості.** Якщо знайшов вразливість, напиши адміністрації в [Discord](https://discord.gg/khBwPSv6GD) особисто, а не публічно.

## Як зібрати самому

Потрібні Windows, [Node.js](https://nodejs.org) 22+, [Rust](https://rustup.rs) і Visual Studio Build Tools («Desktop development with C++»).

```bash
npm install
npm run dev        # запустити для розробки
npm run build      # зібрати інсталятор у src-tauri/target/release/bundle/nsis/
```

Нова версія: підніми `version` у `src-tauri/Cargo.toml` перед збиранням.

Під час розробки лаунчер можна спрямувати на свій бекенд:

```powershell
$env:MC_BACKEND_URL="http://localhost:3000"; npm run dev
```

## Будова

| Папка | Що там |
|---|---|
| `src-tauri/src/` | Уся логіка на Rust: вхід, завантаження, Java, запуск гри, збірки, Discord, оновлення |
| `src-tauri/lang.json` | Переклади (українська, англійська, білоруська) |
| `ui/` | Інтерфейс (HTML, CSS, JS); `bridge.js` — міст між вікном і Rust |
| `scripts/` | Допоміжні скрипти збирання (ключ оновлень, authlib-injector) |
| `src-tauri/resources/` | authlib-injector, вшитий у лаунчер |
| `src-tauri/icons/` | Іконки |

## Ліцензія

Код розповсюджується за ліцензією **GNU GPL v3.0** (див. [LICENSE](LICENSE)). Якщо ти поширюєш змінену версію, її код теж має бути відкритим під GPL-3.0.

Лаунчер містить **authlib-injector** (© yushijinhun, ліцензія AGPL-3.0, код: https://github.com/yushijinhun/authlib-injector) — файл `src-tauri/resources/authlib-injector.jar`. Щоб оновити його, видали цей файл і збери лаунчер знову.

**Назва «Vyrii», «Вирій» і логотип-ластівка не входять у ліцензію.** Якщо робиш власну версію лаунчера, дай їй іншу назву та іконку і зміни адресу бекенду (`src-tauri/src/config.rs`).

Vyrii не пов'язаний з Mojang Studios чи Microsoft. Minecraft — торгова марка Mojang Synergies AB.

---

## English

The launcher for [Vyrii](https://vyrii.net), a network of modded Minecraft servers — written in Rust with Tauri.

**Features:** Discord sign-in, automatic install of Minecraft, mod loaders (Vanilla, Fabric, Forge 1.7.10), mods and Java, checksum-verified files with a "Verify files" button, the server added to the multiplayer list automatically, self-updates that are only installed when their ed25519 signature is valid, Discord Rich Presence, and a Ukrainian / English / Belarusian interface.

**Security:** all sign-in checks happen on the server. The private update-signing key is **not** in this repository; only the public verification key is (`src-tauri/update-key.pem`). Please report vulnerabilities privately to the admins on [Discord](https://discord.gg/khBwPSv6GD).

**Build:** Windows with Node.js 22+, Rust and Visual Studio Build Tools — `npm install`, then `npm run dev` for development or `npm run build` to build the installer.

**License:** GNU GPL v3.0. The names "Vyrii" / "Вирій" and the swallow logo are not covered by the license: forks must use a different name and icon and point to their own backend.

Vyrii is not affiliated with Mojang Studios or Microsoft.
