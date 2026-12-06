// Сезонне оформлення. Взимку (грудень — лютий): засніжений арт сервера, північне сяйво,
// гірлянди на вежі та снігопад. Малюємо в маленькому розмірі й розтягуємо без згладжування —
// так пікселі збігаються з пікселями арту. Коли головного екрана не видно — нічого не малюємо.
(() => {
  const month = new Date().getMonth();
  const winter = month === 11 || month <= 1;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TAU = Math.PI * 2;

  // Арт має розмір 1000×640; шар неба — 1 піксель на 4 одиниці арту (як «піксель» самого арту)
  const ART_W = 1000, ART_H = 640, SKY_W = 250, SKY_H = 160;

  /** Гірлянди на вежі: [x початку, x кінця, y, провис] у координатах арту */
  const GARLANDS = { arcanatech: [[744, 836, 236, 16], [742, 838, 346, 18]] };
  const LIGHT_COLORS = [[255, 207, 107], [111, 243, 224], [255, 138, 122], [195, 166, 255], [138, 255, 176]];

  /** Стрічки сяйва: висота, хвилі, складки (повільно рухаються) */
  const RIBBONS = [
    { y0: 120, a: 26, l: 520, p: 0.4, w: 0.12, h: 90, l3: 300, p3: 1.1, w3: 0.09, l4: 140, w4: 0.2, s: 1.0 },
    { y0: 175, a: 18, l: 380, p: 2.2, w: -0.1, h: 60, l3: 220, p3: 0.3, w3: -0.08, l4: 110, w4: -0.17, s: 0.7 },
  ];
  const GREEN = [125, 255, 196], TEAL = [111, 243, 224], VIOLET = [154, 123, 255];

  let sky, snow, skyCtx, snowCtx, skyImg, flakes = [], lights = [];
  let on = false, raf = 0, last = 0, lastSky = 0, t0 = 0;

  const smooth = (a, b, x) => {
    const k = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return k * k * (3 - 2 * k);
  };
  const mix = (c1, c2, f) => [c1[0] + (c2[0] - c1[0]) * f, c1[1] + (c2[1] - c1[1]) * f, c1[2] + (c2[2] - c1[2]) * f];

  function layer(after) {
    const c = document.createElement("canvas");
    c.className = "season-layer";
    c.hidden = true;
    after.after(c);
    return c;
  }

  function init() {
    sky = layer(document.getElementById("bg")); // під затемненням — як частина арту
    snow = layer(document.querySelector(".shade")); // над затемненням — сніг видно й під текстом
    sky.width = SKY_W;
    sky.height = SKY_H;
    skyCtx = sky.getContext("2d");
    snowCtx = snow.getContext("2d");
    skyImg = skyCtx.createImageData(SKY_W, SKY_H);
    let seed = 5;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    flakes = Array.from({ length: 170 }, () => {
      const near = rnd() < 0.3;
      return {
        x: rnd(), y: rnd(), v: near ? 0.24 : 0.12, s: near ? 2 : 1, a: near ? 0.9 : 0.55,
        amp: 0.004 + rnd() * 0.01, m: 0.15 + rnd() * 0.25, ph: rnd() * TAU,
      };
    });
    addEventListener("resize", fit);
    document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
    fit();
  }

  /** Шар неба лежить точно на арті (арт: «cover», притиснутий праворуч); сніг — на все вікно */
  function fit() {
    const W = innerWidth, H = innerHeight;
    const k = Math.max(W / ART_W, H / ART_H);
    Object.assign(sky.style, {
      width: `${ART_W * k}px`, height: `${ART_H * k}px`,
      left: `${W - ART_W * k}px`, top: `${(H - ART_H * k) / 2}px`,
    });
    // Пікселі снігу — 2 одиниці арту
    snow.width = Math.max(1, Math.round(W / (2 * k)));
    snow.height = Math.max(1, Math.round(H / (2 * k)));
    Object.assign(snow.style, { left: "0", top: "0", width: "100%", height: "100%" });
    if (on && reduce) draw(0, 0);
  }

  function drawSky(t) {
    const d = skyImg.data;
    const acc = new Float32Array(SKY_W * SKY_H * 4);
    const add = (px, py, c, a) => {
      if (px < 0 || py < 0 || px >= SKY_W || py >= SKY_H || !(a > 0.004)) return;
      const i = (py * SKY_W + px) * 4;
      acc[i] += c[0] * a;
      acc[i + 1] += c[1] * a;
      acc[i + 2] += c[2] * a;
      acc[i + 3] += a;
    };
    // Північне сяйво
    for (const r of RIBBONS) {
      for (let px = 0; px < SKY_W; px++) {
        const x = px * 4;
        const env = smooth(140, 460, x) * (1 - 0.35 * smooth(820, 1000, x));
        if (env <= 0) continue;
        const yb = r.y0 + r.a * Math.sin((TAU * x) / r.l + r.p + TAU * r.w * t);
        const hgt = r.h * (0.55 + 0.45 * Math.sin((TAU * x) / r.l3 + r.p3 + TAU * r.w3 * t));
        const fold = 0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.sin((TAU * x) / r.l4 + TAU * r.w4 * t), 2);
        for (let py = Math.ceil((yb - hgt) / 4); py * 4 <= yb; py++) {
          const f = (yb - py * 4) / hgt; // 0 — нижній край, 1 — верх
          if (f < 0 || f > 1) continue;
          const col = f < 0.5 ? mix(GREEN, TEAL, f * 2) : mix(TEAL, VIOLET, (f - 0.5) * 2);
          add(px, py, col, r.s * env * fold * (0.36 * Math.pow(1 - f, 1.2) + (f < 0.12 ? 0.18 : 0)));
        }
      }
    }
    // Гірлянди
    for (const l of lights) {
      const a = 0.55 + 0.45 * Math.sin(TAU * 0.25 * t + l.ph);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) add(l.x + dx, l.y + dy, l.c, dx || dy ? 0.3 * a : a);
    }
    for (let i = 0; i < acc.length; i += 4) {
      const a = acc[i + 3];
      if (a <= 0) {
        d[i + 3] = 0;
        continue;
      }
      d[i] = acc[i] / a;
      d[i + 1] = acc[i + 1] / a;
      d[i + 2] = acc[i + 2] / a;
      d[i + 3] = Math.min(1, a) * 255;
    }
    skyCtx.putImageData(skyImg, 0, 0);
  }

  function drawSnow(t, dt) {
    const w = snow.width, h = snow.height;
    snowCtx.clearRect(0, 0, w, h);
    snowCtx.fillStyle = "#fff";
    for (const f of flakes) {
      f.y = (f.y + f.v * dt) % 1;
      const x = (f.x + f.amp * Math.sin(TAU * f.m * t + f.ph)) * w;
      snowCtx.globalAlpha = f.a;
      snowCtx.fillRect(Math.round(x), Math.round(f.y * h), f.s, f.s);
    }
    snowCtx.globalAlpha = 1;
  }

  function draw(t, dt) {
    drawSnow(t, dt);
    drawSky(t);
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (now - last < 33) return; // сніг — до 30 кадрів на секунду
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const t = (now - t0) / 1000;
    drawSnow(t, dt);
    if (now - lastSky >= 66) {
      lastSky = now; // сяйво рухається повільно — 15 кадрів на секунду досить
      drawSky(t);
    }
  }

  function start() {
    if (!on || raf || document.hidden) return;
    if (reduce) return draw(0, 0); // без руху: одна нерухома картинка
    t0 = last = lastSky = performance.now();
    raf = requestAnimationFrame(frame);
  }

  function stop() {
    cancelAnimationFrame(raf);
    raf = 0;
  }

  window.season = {
    winter,
    /** Арт сервера: взимку — засніжений варіант того самого файлу */
    art: (file) => (winter ? file.replace(/\.svg$/, "-winter.svg") : file),
    /** Вибрано сервер: гірлянди є лише там, де на арті є вежа */
    setServer(id) {
      if (!winter) return;
      lights = [];
      for (const [x1, x2, y, sag] of GARLANDS[String(id).toLowerCase()] ?? []) {
        for (let i = 0; i <= 9; i++) {
          const u = i / 9;
          lights.push({
            x: Math.round((x1 + (x2 - x1) * u) / 4),
            y: Math.round((y + sag * 4 * u * (1 - u)) / 4),
            c: LIGHT_COLORS[lights.length % LIGHT_COLORS.length],
            ph: lights.length * 1.7,
          });
        }
      }
      if (on && reduce) draw(0, 0);
    },
    /** Головний екран показано або сховано */
    active(visible) {
      if (!winter) return;
      if (!sky) init();
      on = visible;
      sky.hidden = snow.hidden = !visible;
      if (visible) start();
      else stop();
    },
  };
})();
