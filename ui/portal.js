// Мить запуску гри: поверх головного екрана відкривається піксельний портал у світ сервера.
// Лаунчер показує його кілька секунд, поки запускається Minecraft, а потім ховається сам.
(() => {
  const N = 88; // портал малюємо 88×88 пікселів і розтягуємо без згладжування
  const CX = N / 2, CY = N / 2, R = 31;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Від темного фіолетового до бірюзи й білого
  const PAL = ["#1b0f38", "#2a1450", "#45207a", "#6a2fb0", "#8f4fe0", "#4fb8d8", "#6ff3e0", "#c9fff6", "#ffffff"].map((h) => {
    const n = parseInt(h.slice(1), 16);
    return (255 << 24) | ((n & 255) << 16) | (n & 0xff00) | (n >> 16); // ABGR для Uint32Array
  });

  const el = document.getElementById("portal");
  const canvas = document.getElementById("portal-canvas");
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(N, N);
  const px = new Uint32Array(img.data.buffer);

  // Наперед: відстань і кут кожного пікселя від центру, і сталий «шум»
  const dist = new Float32Array(N * N), ang = new Float32Array(N * N), noise = new Float32Array(N * N), noise2 = new Float32Array(N * N);
  let seed = 9;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x, dx = x - CX + 0.5, dy = y - CY + 0.5;
      dist[i] = Math.hypot(dx, dy);
      ang[i] = Math.atan2(dy, dx);
      noise[i] = rnd();
      noise2[i] = rnd();
    }
  }

  function draw(t) {
    for (let i = 0; i < N * N; i++) {
      const r = dist[i], th = ang[i];
      let k = -1;
      if (r < R - 1.5) {
        const v = Math.sin(5 * th + r * 0.42 - t * Math.PI) * 0.5 + 0.5; // спіральні рукави
        k = (1 - r / R) * 4.2 + v * 2.6 + (noise[i] - 0.5) * 0.8;
        if (r < 5) k = 8;
        else if (r < 8) k = Math.max(k, 7);
        k = Math.max(0, Math.min(8, Math.round(k)));
      } else if (r < R + 0.8) {
        k = Math.floor(th * 9 + t * 4) & 1 ? 6 : 7; // яскравий край, що біжить по колу
      } else if (r < R + 9) {
        const s = Math.sin((th + (t * Math.PI) / 7 + (r - R) * 0.18) * 7) * 0.5 + 0.5; // іскри, які затягує всередину
        if (noise[i] < (1 - (r - R) / 9) * 0.32 * s) k = noise2[i] < 0.5 ? 6 : 4;
      }
      px[i] = k < 0 ? 0 : PAL[k];
    }
    ctx.putImageData(img, 0, 0);
  }

  let raf = 0, t0 = 0, last = 0, timer = 0;
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (now - last < 33) return; // до 30 кадрів на секунду
    last = now;
    draw((now - t0) / 1000);
  }

  function close() {
    cancelAnimationFrame(raf);
    raf = 0;
    clearTimeout(timer);
    el.classList.add("hidden");
    document.getElementById("screen-main").classList.remove("launching");
  }

  window.portal = {
    /** Показати портал у світ сервера name. Сам закриється за кілька секунд (лаунчер на той час уже сховається) */
    open(name) {
      close();
      document.getElementById("portal-name").textContent = name;
      document.getElementById("screen-main").classList.add("launching");
      el.classList.remove("hidden");
      t0 = last = performance.now();
      draw(0.7);
      if (!reduce) raf = requestAnimationFrame(frame);
      timer = setTimeout(close, 4000);
    },
    close,
  };
})();
