// 柜内影像模拟器：纯确定性地合成 PNG（无外部图像依赖）。
// 题目场景固定三格：
//   A-01 常规留物（行李箱+背包，两角均清晰可见）
//   A-02 薄件格（文件袋平铺，前左角看似空、后右角可见；隐藏传感层两角均可勾出）
//   A-03 门况差异格（当前关门证据 vs 晚到旧照片的开门门缝）
// 每个关门事件每个方位生成两层：visible（柜内实拍风）与 hidden（传感器增强层，前端同样解码、计入像素预算）。
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PHOTO_WIDTH = 1600;
export const PHOTO_HEIGHT = 1200;
export const PHOTO_PIXELS = PHOTO_WIDTH * PHOTO_HEIGHT; // 192 万：单窗高清 ≤240 万像素
export const PHOTO_ANGLES = ['front_left', 'back_right'] as const;
export type PhotoAngle = (typeof PHOTO_ANGLES)[number];
export type PhotoLayer = 'visible' | 'hidden';

export const REVIEW_LOCKER_IDS = ['A-01', 'A-02', 'A-03'] as const;
export const REVIEW_WEIGHT_THRESHOLD_G = 150;

export interface ReviewItem { name: string; qty: number; gramsEach: number }
export interface ReviewScenario {
  lockerId: string;
  title: string;
  items: ReviewItem[];
  totalGrams: number;
  // 薄件特征：front_left 视角下几乎不可见
  thinItem?: string;
}

const SCENARIOS: Record<string, ReviewScenario> = {
  'A-01': {
    lockerId: 'A-01', title: '常规留物格',
    items: [
      { name: '行李箱', qty: 1, gramsEach: 4200 },
      { name: '背包', qty: 1, gramsEach: 2800 },
    ],
    totalGrams: 7000,
  },
  'A-02': {
    lockerId: 'A-02', title: '薄件复核格',
    items: [{ name: '文件袋', qty: 1, gramsEach: 320 }],
    totalGrams: 320, thinItem: '文件袋',
  },
  'A-03': {
    lockerId: 'A-03', title: '门况差异格',
    items: [{ name: '外套', qty: 1, gramsEach: 1100 }],
    totalGrams: 1100,
  },
};

export function isReviewLocker(lockerId: string): boolean {
  return (REVIEW_LOCKER_IDS as readonly string[]).includes(lockerId);
}
export function reviewScenario(lockerId: string): ReviewScenario | null {
  return SCENARIOS[lockerId] ?? null;
}

// ---------------- PNG 编码 ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

interface RGB { r: number; g: number; b: number }

class Canvas {
  readonly buf: Buffer;
  constructor(readonly w: number, readonly h: number) {
    this.buf = Buffer.alloc(w * h * 3);
  }
  set(x: number, y: number, c: RGB): void {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3;
    this.buf[i] = c.r; this.buf[i + 1] = c.g; this.buf[i + 2] = c.b;
  }
  fill(c: RGB): void {
    for (let i = 0; i < this.w * this.h; i++) {
      this.buf[i * 3] = c.r; this.buf[i * 3 + 1] = c.g; this.buf[i * 3 + 2] = c.b;
    }
  }
  rect(x0: number, y0: number, x1: number, y1: number, c: RGB): void {
    const xa = Math.max(0, Math.min(x0, x1)); const xb = Math.min(this.w - 1, Math.max(x0, x1));
    const ya = Math.max(0, Math.min(y0, y1)); const yb = Math.min(this.h - 1, Math.max(y0, y1));
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) this.set(x, y, c);
  }
  outline(x0: number, y0: number, x1: number, y1: number, c: RGB, th = 4): void {
    this.rect(x0, y0, x1, y0 + th - 1, c);
    this.rect(x0, y1 - th + 1, x1, y1, c);
    this.rect(x0, y0, x0 + th - 1, y1, c);
    this.rect(x1 - th + 1, y0, x1, y1, c);
  }
  // 梯形（地板透视）
  trapezoid(tl: [number, number], tr: [number, number], br: [number, number], bl: [number, number], c: RGB): void {
    const ys = [tl[1], tr[1], br[1], bl[1]];
    const yMin = Math.max(0, Math.min(...ys)); const yMax = Math.min(this.h - 1, Math.max(...ys));
    const lerp = (a: [number, number], b: [number, number], y: number) => {
      const t = (y - a[1]) / (b[1] - a[1] || 1);
      return a[0] + (b[0] - a[0]) * t;
    };
    for (let y = yMin; y <= yMax; y++) {
      let xl: number; let xr: number;
      if (y < bl[1]) xl = lerp(tl, bl, y); else xl = lerp(bl, br, y);
      if (y < br[1]) xr = lerp(tl, tr, y); else xr = lerp(tr, br, y);
      this.rect(Math.ceil(xl), y, Math.floor(xr), y, c);
    }
  }
  vGradient(x0: number, y0: number, x1: number, y1: number, top: RGB, bottom: RGB): void {
    for (let y = Math.max(0, y0); y <= Math.min(this.h - 1, y1); y++) {
      const t = (y - y0) / ((y1 - y0) || 1);
      this.rect(x0, y, x1, y, {
        r: Math.round(top.r + (bottom.r - top.r) * t),
        g: Math.round(top.g + (bottom.g - top.g) * t),
        b: Math.round(top.b + (bottom.b - top.b) * t),
      });
    }
  }
}

// 极简 5x7 点阵字体（ASCII 标签用，避免任何字体 shaping 依赖）
const FONT: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  ':': ['00000', '00100', '00000', '00000', '00000', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00110', '00110'],
};

function drawText(c: Canvas, text: string, x: number, y: number, scale: number, color: RGB): void {
  let cx = x;
  for (const ch of text.toUpperCase()) {
    const glyph = FONT[ch] ?? FONT[' '];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] === '1') c.rect(cx + gx * scale, y + gy * scale, cx + (gx + 1) * scale - 1, y + (gy + 1) * scale - 1, color);
      }
    }
    cx += 6 * scale;
  }
}

// ---------------- 场景绘制 ----------------
interface RenderOpts {
  lockerId: string;
  angle: PhotoAngle;
  layer: PhotoLayer;
  doorOpen: boolean;
  seq: number;
  grams: number;
}

const C = {
  wallTop: { r: 38, g: 58, b: 84 }, wallBottom: { r: 22, g: 34, b: 52 },
  floorA: { r: 74, g: 88, b: 108 }, floorB: { r: 48, g: 58, b: 74 },
  suitcase: { r: 36, g: 78, b: 130 }, suitcaseEdge: { r: 120, g: 170, b: 230 },
  backpack: { r: 46, g: 128, b: 96 }, backpackEdge: { r: 140, g: 220, b: 180 },
  coat: { r: 134, g: 84, b: 150 }, coatEdge: { r: 208, g: 160, b: 226 },
  fileHidden: { r: 150, g: 156, b: 166 }, fileVisible: { r: 196, g: 64, b: 64 },
  neon: { r: 64, g: 255, b: 196 }, amber: { r: 255, g: 196, b: 84 },
  white: { r: 238, g: 242, b: 248 }, dark: { r: 10, g: 16, b: 26 },
  frameFL: { r: 64, g: 140, b: 230 }, frameBR: { r: 230, g: 140, b: 64 },
  gapLight: { r: 255, g: 236, b: 170 }, shadow: { r: 16, g: 22, b: 32 },
};

function angleShift(angle: PhotoAngle): number {
  return angle === 'front_left' ? -1 : 1;
}

function drawCabinetRoom(cv: Canvas, angle: PhotoAngle, doorOpen: boolean): void {
  cv.vGradient(0, 0, cv.w, cv.h, C.wallTop, C.wallBottom);
  // 透视地板
  const sh = angleShift(angle) * 60;
  cv.trapezoid([120 + sh, 620], [1480 + sh, 620], [1580, 1180], [20, 1180], C.floorA);
  cv.trapezoid([120 + sh, 620], [1480 + sh, 620], [1580, 1180], [20, 1180], C.floorA);
  for (let y = 660; y < 1180; y += 64) cv.rect(20, y, 1580, y + 2, C.floorB);
  // 柜体边框
  cv.outline(14, 14, cv.w - 14, cv.h - 14, angle === 'front_left' ? C.frameFL : C.frameBR, 12);
  if (doorOpen) {
    // 开门门缝：左侧大面积漏光 + 门板斜线
    cv.vGradient(26, 26, 150, cv.h - 26, C.gapLight, { r: 200, g: 150, b: 70 });
    cv.rect(150, 26, 166, cv.h - 26, C.dark);
    drawText(cv, 'DOOR OPEN', 200, 40, 5, C.amber);
  } else {
    cv.rect(26, 26, 46, cv.h - 26, C.dark);
    drawText(cv, 'DOOR CLOSED', 200, 40, 5, { r: 120, g: 200, b: 160 });
  }
}

function drawSuitcase(cv: Canvas, cx: number, baseY: number, s: number, edge: RGB): void {
  const w = 300 * s; const h = 360 * s;
  cv.rect(cx - w / 2 - 14, baseY - h - 14, cx + w / 2 + 14, baseY + 10, C.shadow);
  cv.rect(cx - w / 2, baseY - h, cx + w / 2, baseY, C.suitcase);
  cv.outline(cx - w / 2, baseY - h, cx + w / 2, baseY, edge, 6);
  cv.rect(cx - 40 * s, baseY - h - 36 * s, cx + 40 * s, baseY - h, C.suitcase);
  cv.rect(cx - 12 * s, baseY - h * 0.55, cx + 12 * s, baseY - h * 0.45, edge);
}

function drawBackpack(cv: Canvas, cx: number, baseY: number, s: number): void {
  const w = 220 * s; const h = 280 * s;
  cv.rect(cx - w / 2 - 12, baseY - h - 12, cx + w / 2 + 12, baseY + 8, C.shadow);
  cv.rect(cx - w / 2, baseY - h, cx + w / 2, baseY, C.backpack);
  cv.outline(cx - w / 2, baseY - h, cx + w / 2, baseY, C.backpackEdge, 5);
  cv.rect(cx - w / 2 + 24 * s, baseY - h * 0.62, cx + w / 2 - 24 * s, baseY - h * 0.34, { r: 30, g: 96, b: 74 });
  cv.rect(cx - 18 * s, baseY - h - 26 * s, cx + 18 * s, baseY - h, C.backpack);
}

function drawCoat(cv: Canvas, cx: number, s: number): void {
  const topY = 220; const w = 260 * s; const h = 520 * s;
  cv.rect(cx - 16 * s, topY - 70 * s, cx + 16 * s, topY, C.shadow); // 挂钩
  cv.rect(cx - w / 2, topY, cx + w / 2, topY + h, C.coat);
  cv.outline(cx - w / 2, topY, cx + w / 2, topY + h, C.coatEdge, 5);
  cv.rect(cx - 8 * s, topY + 20 * s, cx + 8 * s, topY + h - 20 * s, { r: 104, g: 60, b: 120 });
}

// 薄件文件袋：visible 层下前左角近乎隐形（低对比、扁平、压在阴影里）
function drawThinFileVisible(cv: Canvas, angle: PhotoAngle): void {
  const sh = angleShift(angle);
  if (angle === 'front_left') {
    // 仅 4px 高、与地板接近的灰条，站在俯视角几乎看不出
    cv.rect(560 + sh * 30, 948, 1040 + sh * 30, 952, { r: 84, g: 96, b: 112 });
    cv.rect(560 + sh * 30, 948, 620 + sh * 30, 952, { r: 96, g: 106, b: 120 });
  } else {
    // 后右角：侧立可见红色封边与白色标签
    cv.rect(520 + sh * 20, 880, 1080 + sh * 20, 1010, { r: 176, g: 182, b: 192 });
    cv.outline(520 + sh * 20, 880, 1080 + sh * 20, 1010, C.fileVisible, 7);
    cv.rect(560 + sh * 20, 900, 880 + sh * 20, 952, C.white);
    drawText(cv, 'FILE', 580 + sh * 20, 908, 4, C.fileVisible);
  }
}

function drawThinFileHidden(cv: Canvas, angle: PhotoAngle): void {
  const sh = angleShift(angle) * 30;
  // 传感增强层：两角都把薄件轮廓完整勾出
  cv.outline(520 + sh, 880, 1080 + sh, 1010, C.neon, 7);
  cv.rect(520 + sh, 880, 1080 + sh, 1010, { r: 0, g: 90, b: 70 });
  drawText(cv, 'THIN ITEM: FILE BAG', 540 + sh, 930, 4, C.neon);
}

function drawHiddenLayer(cv: Canvas, sc: ReviewScenario, angle: PhotoAngle, opts: RenderOpts): void {
  cv.fill(C.dark);
  cv.outline(14, 14, cv.w - 14, cv.h - 14, C.neon, 8);
  drawText(cv, 'HIDDEN SENSOR LAYER', 60, 90, 6, C.neon);
  drawText(cv, `${opts.lockerId} ${angle}`, 60, 160, 5, C.white);
  const sh = angleShift(angle);
  if (sc.lockerId === 'A-01') {
    cv.outline(360 + sh * 40, 560, 700 + sh * 40, 980, C.neon, 6);
    drawText(cv, 'SUITCASE X1', 380 + sh * 40, 720, 4, C.neon);
    cv.outline(900 + sh * 40, 660, 1180 + sh * 40, 980, C.amber, 6);
    drawText(cv, 'BACKPACK X1', 900 + sh * 40, 800, 4, C.amber);
  } else if (sc.lockerId === 'A-02') {
    drawThinFileHidden(cv, angle);
  } else {
    cv.outline(620 + sh * 30, 220, 940 + sh * 30, 780, C.neon, 6);
    drawText(cv, 'COAT X1', 640 + sh * 30, 480, 4, C.neon);
  }
  drawText(cv, `WT ${opts.grams} G`, 60, 1080, 5, C.white);
}

function drawVisibleLayer(cv: Canvas, sc: ReviewScenario, angle: PhotoAngle, doorOpen: boolean, grams: number, seq: number): void {
  drawCabinetRoom(cv, angle, doorOpen);
  const sh = angleShift(angle);
  if (sc.lockerId === 'A-01') {
    drawSuitcase(cv, 560 + sh * 40, 1000, 1, C.suitcaseEdge);
    drawBackpack(cv, 1060 + sh * 40, 1000, 1);
  } else if (sc.lockerId === 'A-02') {
    drawThinFileVisible(cv, angle);
  } else {
    drawCoat(cv, 820 + sh * 30, 1);
  }
  // 方位与核验信息条
  drawText(cv, angle === 'front_left' ? 'FRONT-LEFT CORNER' : 'BACK-RIGHT CORNER', 60, 100, 5, C.white);
  drawText(cv, `${sc.lockerId} SEQ ${seq}`, 1180, 100, 5, C.white);
  drawText(cv, `LOAD ${grams} G TH ${REVIEW_WEIGHT_THRESHOLD_G} G`, 60, 1120, 4, C.white);
}

export function renderPng(opts: RenderOpts): Buffer {
  const sc = reviewScenario(opts.lockerId);
  if (!sc) throw new Error(`unknown review scenario ${opts.lockerId}`);
  const cv = new Canvas(PHOTO_WIDTH, PHOTO_HEIGHT);
  if (opts.layer === 'hidden') drawHiddenLayer(cv, sc, opts.angle, opts);
  else drawVisibleLayer(cv, sc, opts.angle, opts.doorOpen, opts.grams, opts.seq);

  // 加 PNG 滤镜字节 0（每行前缀）后 zlib 压缩
  const raw = Buffer.alloc((PHOTO_WIDTH * 3 + 1) * PHOTO_HEIGHT);
  for (let y = 0; y < PHOTO_HEIGHT; y++) {
    raw[y * (PHOTO_WIDTH * 3 + 1)] = 0;
    cv.buf.copy(raw, y * (PHOTO_WIDTH * 3 + 1) + 1, y * PHOTO_WIDTH * 3, (y + 1) * PHOTO_WIDTH * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(PHOTO_WIDTH, 0);
  ihdr.writeUInt32BE(PHOTO_HEIGHT, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // color type RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const meta = Buffer.from(
    `Comment\0${JSON.stringify({ locker: opts.lockerId, angle: opts.angle, layer: opts.layer, door: opts.doorOpen ? 'open' : 'closed', seq: opts.seq, grams: opts.grams })}`,
    'ascii',
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', meta),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export interface RenderedPhoto {
  buffer: Buffer;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  pixels: number;
}

export function renderPhoto(opts: RenderOpts): RenderedPhoto {
  const buffer = renderPng(opts);
  return {
    buffer,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    bytes: buffer.length,
    width: PHOTO_WIDTH,
    height: PHOTO_HEIGHT,
    pixels: PHOTO_PIXELS,
  };
}

// 落盘到数据目录，返回相对文件名
export function savePhoto(dataDir: string, lockerId: string, photoId: string, buf: Buffer): string {
  const dir = path.join(dataDir, 'review-photos');
  fs.mkdirSync(dir, { recursive: true });
  const rel = path.join('review-photos', `${photoId}.png`);
  fs.writeFileSync(path.join(dataDir, rel), buf);
  return rel;
}
