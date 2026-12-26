import { Canvas, type CanvasRenderingContext2D } from 'nsh';

// A small, deterministic landscape drawn in the hero's own coordinate space.
// Drawing it at the measured size keeps the contours sharp at any display scale.
function landscape(cx: CanvasRenderingContext2D, width: number, height: number) {
  let seed = 728;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const scale = height / 200;
  cx.scale(scale, scale);
  const w = width / scale;
  const sun = w * 0.72;
  const sky = cx.createRadialGradient(sun, 95, 8, sun, 95, w * 0.64);
  sky.addColorStop(0, '#f8ce89');
  sky.addColorStop(0.27, '#a6c8a3');
  sky.addColorStop(0.68, '#478e81');
  sky.addColorStop(1, '#104e43');
  cx.fillStyle = sky;
  cx.fillRect(0, 0, w, 200);
  cx.fillStyle = '#ffedba';
  cx.beginPath();
  cx.arc(sun, 65, 28, 0, Math.PI * 2);
  cx.fill();

  // Haze gathers at the foot of the hills.
  cx.fillStyle = '#fff4c538';
  for (let i = 0; i < 42; i++) {
    const x = w * (0.28 + 0.72 * random());
    cx.fillRect(x, 50 + 60 * random(), 2 + random() * 90, 0.35 + random() * 0.8);
  }
  for (const [x, y, size] of [
    [0.58, 41, 5],
    [0.6, 36, 3],
    [0.56, 48, 3.7],
    [0.83, 52, 3],
    [0.85, 45, 4],
  ]) {
    cx.strokeStyle = '#174e47';
    cx.lineWidth = 1;
    cx.beginPath();
    cx.moveTo(x * w - size, y - size * 0.4);
    cx.quadraticCurveTo(x * w, y - size * 0.3, x * w, y + 1.5);
    cx.quadraticCurveTo(x * w + 1, y - 1.5, x * w + size, y - size * 0.5);
    cx.stroke();
  }

  function ridge(points: number[], color: string, base: number, trees = 0) {
    cx.fillStyle = color;
    cx.beginPath();
    cx.moveTo(0, base);
    for (let x = 0; x <= w + 2; x += 2) {
      const p = Math.min((x / w) * (points.length - 1), points.length - 1.001);
      const a = Math.floor(p);
      const y = Math.min(
        base,
        points[a] +
          (points[a + 1] - points[a]) * (p - a) +
          Math.sin(x / 8) * 1.3 +
          Math.cos(x / 3) * 0.6 +
          random() * 1.3,
      );
      cx.lineTo(x, y);
      if (trees) {
        const h = trees * random() * (0.5 + random() * 0.5);
        cx.lineTo(x + 1, y - h);
        cx.lineTo(x + 2, y);
      }
    }
    cx.lineTo(w + 2, base);
    cx.fill();
  }
  ridge(
    [62, 67, 58, 65, 54, 74, 63, 70, 83, 66, 73, 90, 81, 96, 88, 84, 70, 78, 60, 75, 55],
    '#80a998',
    136,
  );
  ridge([90, 76, 82, 74, 54, 68, 82, 71, 80, 97, 91, 105, 92, 100, 83, 75, 66, 81], '#59988a', 136);
  ridge([70, 44, 77, 72, 62, 81, 73, 92, 96, 110, 105, 117, 101, 95, 82, 90], '#3a8276', 136);
  ridge([62, 55, 73, 69, 92, 94, 105, 114, 117, 128, 131, 119, 108, 99, 71], '#246a60', 136, 5);
  const lake = cx.createLinearGradient(0, 133, 0, 200);
  lake.addColorStop(0, '#90bda1');
  lake.addColorStop(1, '#27675f');
  cx.fillStyle = lake;
  cx.fillRect(0, 133, w, 67);
  for (let i = 0; i < 150; i++) {
    cx.fillStyle = i % 2 ? '#c5e1b854' : '#266e6350';
    cx.fillRect(random() * w, 133 + random() * 67, random() * 40, 0.65);
  }
  cx.fillStyle = '#ffe49a96';
  for (let i = 0; i < 46; i++) {
    const y = random();
    cx.fillRect(
      sun + (random() - 0.6) * (45 + y * 24),
      133 + y * 54,
      2 + random() * 24,
      random() * 1.5,
    );
  }
  // Two wooded headlands frame the water.
  ridge(
    [60, 75, 73, 84, 101, 116, 120, 128, 135, 148, 161, 161, 161, 161, 161, 161, 161, 161],
    '#16594f',
    147,
    8,
  );
  ridge(
    [
      150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 148, 139, 137, 125, 120,
      110, 97,
    ],
    '#1b5b51',
    146,
    7,
  );
  function pine(x: number, y: number, h: number) {
    cx.beginPath();
    cx.moveTo(x, y - h);
    for (const side of [1, -1]) {
      for (let i = 1; i < 9; i++) {
        const dy = side === 1 ? i : 9 - i;
        const dx = h * (0.025 + dy * 0.017) * side;
        cx.lineTo(x + dx * (side === 1 ? 0.35 : 1), y - h + (dy * h) / 9);
        cx.lineTo(x + dx * (side === 1 ? 1 : 0.35), y - h + (dy * h) / 9);
      }
      if (side === 1) cx.lineTo(x, y);
    }
    cx.fill();
  }
  cx.fillStyle = '#10483f';
  for (let i = 0; i < 48; i++) {
    const f = random();
    pine(w * (1 - f * 0.185), 158 + f * 28, (1 - f) * (36 + 52 * random()) + 8);
  }
  ridge(
    [
      130, 130, 138, 145, 149, 154, 163, 167, 181, 196, 207, 212, 215, 209, 202, 187, 177, 166, 155,
      145,
    ],
    '#0e473e',
    215,
    7,
  );
  cx.fillStyle = '#0a3b34';
  for (let i = 0; i < 42; i++) {
    const f = random();
    pine(w * (0.36 + f * 0.23), 169 + f * 40, (1 - f) * (32 + random() * 54) + 15);
  }
  const shade = cx.createLinearGradient(0, 0, w * 0.68, 0);
  shade.addColorStop(0, '#104e43');
  shade.addColorStop(0.22, '#104e43ef');
  shade.addColorStop(0.65, '#104e4360');
  shade.addColorStop(1, '#104e4300');
  cx.fillStyle = shade;
  cx.fillRect(0, 0, w, 200);
}

export function Landscape() {
  return (
    <Canvas
      accessibilityElementsHidden
      class="absolute inset-0"
      draw={(cx, size) => landscape(cx, size.width, size.height)}
    />
  );
}
