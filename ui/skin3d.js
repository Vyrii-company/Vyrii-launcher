// 3D-перегляд скіна на чистому WebGL (без бібліотек).
// Персонажа можна крутити мишкою; коли його не чіпають — він повільно обертається сам
// і легенько махає руками.
//
// Використання:
//   const viewer = createSkinViewer(canvas);
//   viewer.setSkin(img /* Image або null */, slim /* true/false */);

/* eslint-disable no-unused-vars */
function createSkinViewer(canvas) {
  const gl = canvas.getContext("webgl", { antialias: true, alpha: true, premultipliedAlpha: false });
  if (!gl) {
    // Немає WebGL (дуже рідко) — показуємо 2D-вигляд
    return { setSkin: (img, slim) => drawBody(canvas, img, slim), destroy() {} };
  }

  // ── Шейдери ──────────────────────────────────────────────────────────────
  const VS = `
    attribute vec3 aPos; attribute vec2 aUv; attribute float aShade;
    uniform mat4 uMvp;
    varying vec2 vUv; varying float vShade;
    void main() { gl_Position = uMvp * vec4(aPos, 1.0); vUv = aUv; vShade = aShade; }`;
  const FS = `
    precision mediump float;
    uniform sampler2D uTex; uniform bool uOverlay; uniform bool uTranslucent;
    varying vec2 vUv; varying float vShade;
    void main() {
      vec4 c = texture2D(uTex, vUv);
      // Другий шар — як вирізка: піксель або є (суцільний), або його немає.
      // Так напівпрозорі краї (напр. манжети) не дають темних смужок на тлі лаунчера.
      if (uOverlay && c.a < 0.1) discard;
      if (uOverlay && uTranslucent) discard;
      gl_FragColor = vec4(c.rgb * vShade, 1.0);
    }`;
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  gl.useProgram(prog);
  const loc = {
    pos: gl.getAttribLocation(prog, "aPos"),
    uv: gl.getAttribLocation(prog, "aUv"),
    shade: gl.getAttribLocation(prog, "aShade"),
    mvp: gl.getUniformLocation(prog, "uMvp"),
    overlay: gl.getUniformLocation(prog, "uOverlay"),
    translucent: gl.getUniformLocation(prog, "uTranslucent"),
  };

  // ── Матриці ──────────────────────────────────────────────────────────────
  const mul = (a, b) => {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++)
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  };
  const ident = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const translate = (x, y, z) => { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; };
  const rotX = (a) => { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]); };
  const rotY = (a) => { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]); };
  const rotZ = (a) => { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); };
  const perspective = (fov, aspect, near, far) => {
    const f = 1 / Math.tan(fov / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  };

  // ── Геометрія ────────────────────────────────────────────────────────────
  // Коробка (частина тіла) з розгорткою текстури як у Minecraft.
  // [x,y,z] — центр, [w,h,d] — розмір, [u,v] — де частина лежить на скіні, inflate — «товщина» другого шару.
  function box(texW, texH, u, v, w, h, d, inflate) {
    const W = w / 2 + inflate, H = h / 2 + inflate, D = d / 2 + inflate;
    const verts = [];
    // Грань: 4 кути (позиції) + прямокутник на текстурі [u0,v0,u1,v1] + яскравість
    const face = (p, uvRect, shade) => {
      // Трохи «всередину» пікселя (E), щоб на краях не просвічували сусідні ділянки скіна (смужки на тонких руках)
      const E = 0.03;
      const [u0, v0, u1, v1] = uvRect.map((n, i) => (n + (i < 2 ? E : -E)) / (i % 2 ? texH : texW));
      const uv = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
      for (const i of [0, 1, 2, 0, 2, 3]) verts.push(...p[i], ...uv[i], shade);
    };
    // Порядок кутів: лівий верх, правий верх, правий низ, лівий низ (як дивитися на грань ззовні)
    face([[-W, H, D], [W, H, D], [W, -H, D], [-W, -H, D]], [u + d, v + d, u + d + w, v + d + h], 1.0); // перед
    face([[W, H, -D], [-W, H, -D], [-W, -H, -D], [W, -H, -D]], [u + 2 * d + w, v + d, u + 2 * d + 2 * w, v + d + h], 0.75); // зад
    face([[-W, H, -D], [-W, H, D], [-W, -H, D], [-W, -H, -D]], [u, v + d, u + d, v + d + h], 0.85); // права сторона персонажа
    face([[W, H, D], [W, H, -D], [W, -H, -D], [W, -H, D]], [u + d + w, v + d, u + 2 * d + w, v + d + h], 0.85); // ліва сторона
    face([[-W, H, -D], [W, H, -D], [W, H, D], [-W, H, D]], [u + d, v, u + d + w, v + d], 1.1); // верх
    face([[-W, -H, D], [W, -H, D], [W, -H, -D], [-W, -H, -D]], [u + d + w, v, u + d + 2 * w, v + d], 0.6); // низ (ширина w, як і верх — інакше на тонких руках захоплює чужий стовпчик)
    return verts;
  }

  let parts = []; // { buf, count, center, pivot, overlay, swing }
  let texture = gl.createTexture();

  function buildModel(texW, texH, slim) {
    for (const p of parts) gl.deleteBuffer(p.buf);
    parts = [];
    const modern = texH === 64;
    const aw = slim && modern ? 3 : 4;
    const armX = 4 + aw / 2;

    // [назва, центр, розмір, uv основи, uv другого шару, товщина шару, точка обертання, рух]
    const defs = [
      ["head", [0, 28, 0], [8, 8, 8], [0, 0], [32, 0], 0.5, null, 0],
      ["body", [0, 18, 0], [8, 12, 4], [16, 16], modern ? [16, 32] : null, 0.25, null, 0],
      ["rArm", [-armX, 18, 0], [aw, 12, 4], [40, 16], modern ? [40, 32] : null, 0.25, [-armX, 22, 0], 1],
      ["lArm", [armX, 18, 0], [aw, 12, 4], modern ? [32, 48] : [40, 16], modern ? [48, 48] : null, 0.25, [armX, 22, 0], -1],
      ["rLeg", [-2, 6, 0], [4, 12, 4], [0, 16], modern ? [0, 32] : null, 0.25, [-2, 12, 0], -1],
      ["lLeg", [2, 6, 0], [4, 12, 4], modern ? [16, 48] : [0, 16], modern ? [0, 48] : null, 0.25, [2, 12, 0], 1],
    ];
    for (const [name, center, [w, h, d], uvBase, uvOver, infl, pivot, swing] of defs) {
      for (const [uvs, inflate, overlay] of [[uvBase, 0, false], [uvOver, infl, true]]) {
        if (!uvs) continue;
        const data = new Float32Array(box(texW, texH, uvs[0], uvs[1], w, h, d, inflate));
        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        parts.push({ name, buf, count: data.length / 6, center, pivot, overlay, swing });
      }
    }
  }

  /** Сірий «манекен», коли скіна немає */
  function placeholderTexture() {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const x = c.getContext("2d");
    x.fillStyle = "#3a3e4c";
    x.fillRect(0, 0, 64, 64);
    x.clearRect(32, 0, 32, 16); // без шапки
    x.clearRect(0, 32, 64, 16); // без другого шару
    x.clearRect(48, 48, 16, 16);
    x.clearRect(0, 48, 16, 16);
    return c;
  }

  function setSkin(img, slim) {
    const src = img ?? placeholderTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    buildModel(src.width, src.height, !!slim);
  }

  // ── Керування мишкою ─────────────────────────────────────────────────────
  let yaw = 0.5, pitch = 0.08, dragging = false, lastX = 0, lastY = 0, idleSince = 0;
  canvas.style.cursor = "grab";
  canvas.addEventListener("pointerdown", (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = "grabbing";
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    yaw += (e.clientX - lastX) * 0.012;
    pitch = Math.max(-0.7, Math.min(0.7, pitch + (e.clientY - lastY) * 0.008));
    lastX = e.clientX;
    lastY = e.clientY;
  });
  const stop = () => {
    dragging = false;
    idleSince = performance.now();
    canvas.style.cursor = "grab";
  };
  canvas.addEventListener("pointerup", stop);
  canvas.addEventListener("pointercancel", stop);

  // ── Малювання ────────────────────────────────────────────────────────────
  let raf = 0, lastT = performance.now();
  function frame(t) {
    // Вікно профілю закрите — зупиняємось зовсім (знову почнемо, коли канвас стане видимим)
    if (!canvas.isConnected || canvas.offsetParent === null) {
      raf = 0;
      return;
    }
    raf = requestAnimationFrame(frame);
    const dt = Math.min((t - lastT) / 1000, 0.1);
    lastT = t;

    // Автообертання через 2 с після того, як відпустили мишку
    if (!dragging && t - idleSince > 2000) yaw += dt * 0.6;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const proj = perspective(0.62, w / h, 1, 200);
    const view = mul(translate(0, 0, -66), mul(rotX(pitch), mul(rotY(yaw), translate(0, -16, 0))));
    const vp = mul(proj, view);
    const swing = Math.sin(t / 600) * 0.12;

    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Спершу основний шар, потім суцільні пікселі другого шару, потім його напівпрозорі пікселі
    for (const [overlay, translucent] of [[false, false], [true, false], [true, true]]) {
      gl.uniform1i(loc.overlay, overlay ? 1 : 0);
      gl.uniform1i(loc.translucent, translucent ? 1 : 0);
      gl.depthMask(!translucent);
      for (const p of parts) {
        if (p.overlay !== overlay) continue;
        let model = translate(...p.center);
        if (p.pivot && p.swing) {
          const [px, py, pz] = p.pivot;
          const sway = p.name.endsWith("Arm") ? rotZ(p.swing * 0.04) : ident();
          const rot = mul(rotX(swing * p.swing), sway);
          model = mul(translate(px, py, pz), mul(rot, mul(translate(-px, -py, -pz), model)));
        }
        gl.uniformMatrix4fv(loc.mvp, false, mul(vp, model));
        gl.bindBuffer(gl.ARRAY_BUFFER, p.buf);
        gl.enableVertexAttribArray(loc.pos);
        gl.vertexAttribPointer(loc.pos, 3, gl.FLOAT, false, 24, 0);
        gl.enableVertexAttribArray(loc.uv);
        gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, 24, 12);
        gl.enableVertexAttribArray(loc.shade);
        gl.vertexAttribPointer(loc.shade, 1, gl.FLOAT, false, 24, 20);
        gl.drawArrays(gl.TRIANGLES, 0, p.count);
      }
    }
    gl.depthMask(true);
  }
  /** Почати малювати знову (якщо зупинились, поки вікно було закрите) */
  function wake() {
    if (raf) return;
    lastT = performance.now();
    raf = requestAnimationFrame(frame);
  }
  // Канвас знову з'явився на екрані — оживаємо
  const seen = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) wake();
  });
  seen.observe(canvas);

  setSkin(null, false);
  wake();

  return {
    setSkin,
    wake,
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
      seen.disconnect();
    },
  };
}
