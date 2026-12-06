// Малювання скіна: аватар (обличчя) і вигляд спереду на повний зріст.
// Скін Minecraft — картинка 64×64 (або старий формат 64×32), де кожна частина тіла має своє місце.

/** Завантажити картинку з data:URL */
function loadImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Аватар: обличчя 8×8 зі скіна + шар «шапки» поверх. Без скіна — перша літера ніку. */
function drawFace(canvas, img, nick) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, W);
  if (!img) {
    ctx.fillStyle = "#2d2450";
    ctx.fillRect(0, 0, W, W);
    ctx.fillStyle = "#efe6d2";
    ctx.font = `bold ${Math.round(W * 0.5)}px system-ui`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((nick || "?").charAt(0).toUpperCase(), W / 2, W * 0.54);
    return;
  }
  ctx.drawImage(img, 8, 8, 8, 8, 0, 0, W, W); // обличчя
  ctx.drawImage(img, 40, 8, 8, 8, 0, 0, W, W); // шапка / зачіска
}

/** Повний зріст спереду. canvas має бути 128×256 (16×32 «пікселів скіна» × 8). */
function drawBody(canvas, img, slim) {
  const ctx = canvas.getContext("2d");
  const S = canvas.width / 16;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (!img) {
    // Силует-заглушка, коли скіна немає
    ctx.fillStyle = "#2a2e3a";
    for (const [x, y, w, h] of [[4, 0, 8, 8], [4, 8, 8, 12], [0, 8, 4, 12], [12, 8, 4, 12], [4, 20, 4, 12], [8, 20, 4, 12]]) {
      ctx.fillRect(x * S, y * S, w * S, h * S);
    }
    return;
  }

  const modern = img.height === 64;
  const aw = slim && modern ? 3 : 4; // ширина руки

  const part = (sx, sy, sw, sh, dx, dy, mirror = false) => {
    if (!mirror) {
      ctx.drawImage(img, sx, sy, sw, sh, dx * S, dy * S, sw * S, sh * S);
      return;
    }
    ctx.save();
    ctx.translate((dx + sw) * S, dy * S);
    ctx.scale(-1, 1);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw * S, sh * S);
    ctx.restore();
  };

  const rArmX = 4 - aw; // права рука (зліва для глядача)
  // Основний шар
  part(8, 8, 8, 8, 4, 0); // голова
  part(20, 20, 8, 12, 4, 8); // тулуб
  part(44, 20, aw, 12, rArmX, 8); // права рука
  part(4, 20, 4, 12, 4, 20); // права нога
  if (modern) {
    part(36, 52, aw, 12, 12, 8); // ліва рука
    part(20, 52, 4, 12, 8, 20); // ліва нога
  } else {
    part(44, 20, aw, 12, 12, 8, true); // у старому форматі ліва = дзеркальна права
    part(4, 20, 4, 12, 8, 20, true);
  }

  // Другий шар (шапка, куртка, рукави, штани)
  part(40, 8, 8, 8, 4, 0);
  if (modern) {
    part(20, 36, 8, 12, 4, 8);
    part(44, 36, aw, 12, rArmX, 8);
    part(52, 52, aw, 12, 12, 8);
    part(4, 36, 4, 12, 4, 20);
    part(4, 52, 4, 12, 8, 20);
  }
}
