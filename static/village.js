"use strict";

// Agent Village: an isometric, blocky village. One house per project, one villager per Claude Code session.
//
// World coordinates are tiles: x runs to the lower right, y to the lower left, z up. A block at (x, y, z)
// fills the unit cube above that point. World pixels: px = (x - y) * 8, py = (x + y) * 4 - z * 8. Everything
// is drawn back to front (by x + y, then z) at a zoom that is a whole number of device pixels, so the pixel
// art stays crisp and nearer blocks correctly cover villagers behind them.

const POLL_MS = 2000;
const FRAME_MS = 50;
const TEX = 8;
const PLOT_W = 8;
const PLOT_D = 10;
const HOOD_GAP = 4;
const STREET_GAP = 11; // low fields between streets, deep enough that front roofs never hide the yards behind
const MARGIN = 4;
const HOUSES_PER_STREET = 5;
const WORLD_ROW = 44;
const SKY_MODES = ["auto", "day", "night"];
const NIGHT_STEPS = 4;
const OY = 96;
// Where villagers stand in their yard (plot-relative tiles), and where their workstation goes.
const SPOTS = [
  { v: [1, 7], p: [2, 6] },
  { v: [4, 7], p: [5, 6] },
  { v: [6, 8], p: [7, 7] },
  { v: [3, 8], p: null },
  { v: [7, 5], p: null },
];
const STATE_ORDER = { waiting: 0, asking: 1, working: 2, idle: 3 };
const STATE_LABEL = { waiting: "needs you", asking: "asked you something", working: "working", idle: "idle" };

const PAL = {
  grass: ["#8bb655", "#7fab4c", "#96c05e", "#76a146"],
  grassSide: ["#7aa748", "#6e9a40"],
  dirt: ["#8d6446", "#7f593d", "#98704f", "#734f36"],
  stone: ["#928d87", "#86817b", "#9e9993", "#7a7570"],
  path: ["#c9a46b", "#bd985f", "#d4b077", "#b08a55"],
  cobble: ["#938e88", "#827d77", "#a39e97", "#76716c"],
  mortar: "#66615c",
  oak: ["#c99f62", "#bd9457", "#d2aa6c"],
  oakDark: "#9b7444",
  bark: ["#6f5034", "#61452d", "#7b5a3c"],
  rings: ["#c19463", "#a97f50"],
  birch: ["#ebe6d8", "#dfd9c8", "#f2eee3"],
  birchMark: "#4a423b",
  leavesOak: ["#5f9441", "#538638", "#6da34b", "#467831"],
  leavesBirch: ["#8fb85a", "#80aa4f", "#9dc466", "#72993f"],
  leavesCherry: ["#f3b9c9", "#eaa6b9", "#f8cdd8", "#dc91a7"],
  glassDark: ["#4d6070", "#57697a"],
  glassGlint: "#8fa5b5",
  glassLit: ["#ffd98a", "#ffcf72", "#ffe2a0"],
  door: ["#7d5434", "#6c482b"],
  doorFrame: "#55381f",
  handle: "#e3bb4f",
  books: ["#a6463b", "#3f6e8c", "#6b8e4e", "#c9a04a", "#7c5068", "#4f7f7b"],
  fireA: ["#ffb347", "#ff8a2b", "#ffd27a"],
  fireB: ["#ff9a3c", "#ffc35e", "#ff7a24"],
  darkOak: ["#5c3d2e", "#523627"],
};
const ROOFS = {
  terracotta: ["#b8593d", "#a84f36", "#c4664b"],
  spruce: ["#6e4c34", "#60422d", "#7a573c"],
  teal: ["#4f807c", "#46716d", "#5b8d88"],
  plum: ["#7e5169", "#6f475c", "#8b5c76"],
  mustard: ["#c9a04a", "#b8913f", "#d4ad57"],
  moss: ["#6f8a4a", "#627b41", "#7c9853"],
};
const ROOF_NAMES = Object.keys(ROOFS);
const ROBES = ["#8b6bb0", "#b5573b", "#4f7f7b", "#c9a04a", "#6f8a4a", "#8c5a3c", "#5e6e9c", "#b0607a"];
const SKINS = ["#f0c8a0", "#d9a47c", "#b07a52", "#8a5a3b", "#f6d7bb"];
const HAIRS = ["#3b2a20", "#6b3f22", "#c9a256", "#2a2a2a", "#9a9a9a", "#a8452e"];
const HATS = [null, null, "#d9b36a", "#5c7a9e", "#a44d34"];

const wrap = document.getElementById("scene-wrap");
const canvas = document.getElementById("scene");
const ctx = canvas.getContext("2d");
const roster = document.getElementById("roster");
const details = document.getElementById("details");
const summary = document.getElementById("summary");

let data = { villagers: [], houses: [] };
let world = null;
let worldKey = "";
let view = { zoom: 2, x: 0, y: 0 };
let userMoved = false;
let selectedId = null;
let hoverId = null;
let online = true;
let loaded = false;
let lastFrame = 0;
let lastRoster = "";
let hits = [];
let dynLights = [];
let bubbles = [];
let skyMode = "auto";
try {
  skyMode = SKY_MODES.includes(localStorage.getItem("village-sky")) ? localStorage.getItem("village-sky") : "auto";
} catch (error) {
  skyMode = "auto";
}
let workingHouses = new Set();

// ---------- small helpers ----------

function hashStr(text) {
  let h = 2166136261;
  for (const ch of String(text)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function h3(a, b, c) {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 1440662683);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

const pick = (list, r) => list[r % list.length];

const rgbCache = new Map();
function rgb(hex) {
  let c = rgbCache.get(hex);
  if (!c) {
    const n = parseInt(hex.slice(1), 16);
    c = [n >> 16, (n >> 8) & 255, n & 255];
    rgbCache.set(hex, c);
  }
  return c;
}

function shade(hex, f) {
  return "#" + rgb(hex).map(v => Math.max(0, Math.min(255, Math.round(v * f))).toString(16).padStart(2, "0")).join("");
}

function nightRGB(r, g, b, n) {
  const f = 1 - 0.46 * n;
  return [r * f * (1 - 0.1 * n) + 14 * n, g * f * (1 - 0.05 * n) + 16 * n, b * f + 38 * n];
}

// A fill colour at a night level. Colours starting with "!" glow: night does not darken them.
const tintCache = new Map();
function tint(hex, level, alpha = 1) {
  alpha = Math.round(alpha * 16) / 16; // fades pass a new alpha every frame; rounding keeps the cache small
  const key = hex + level + ":" + alpha;
  let s = tintCache.get(key);
  if (!s) {
    const glow = hex[0] === "!";
    const [r, g, b] = rgb(glow ? hex.slice(1) : hex);
    const [R, G, B] = glow ? [r, g, b] : nightRGB(r, g, b, level / NIGHT_STEPS);
    s = `rgba(${R | 0},${G | 0},${B | 0},${alpha})`;
    tintCache.set(key, s);
  }
  return s;
}

function toWorld(x, y, z) {
  return [(x - y) * 8 + world.ox, (x + y) * 4 - z * 8 + OY];
}

function blockOrigin(x, y, z) {
  const [px, py] = toWorld(x, y, z + 1);
  return [px - 8, py];
}

const depthOf = (x, y, z) => (x + y) * 32 + z;

function nightness(date = new Date()) {
  if (skyMode === "day") return 0;
  if (skyMode === "night") return 1;
  const h = date.getHours() + date.getMinutes() / 60;
  if (h >= 21 || h < 5) return 1;
  if (h >= 18) return (h - 18) / 3;
  if (h < 8) return 1 - (h - 5) / 3;
  return 0;
}

function ago(epochSeconds) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - epochSeconds));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago";
  return Math.round(s / 86400) + "d ago";
}

const looks = new Map();
function look(v) {
  let lk = looks.get(v.id);
  if (!lk) {
    const h = hashStr(v.id);
    const robe = pick(ROBES, h), skin = pick(SKINS, h >>> 5);
    lk = { robe, robeDark: shade(robe, 0.74), skin, skinDark: shade(skin, 0.8), hair: pick(HAIRS, h >>> 9), hat: pick(HATS, h >>> 13) };
    looks.set(v.id, lk);
  }
  return lk;
}

function shortName(v) {
  const prefix = v.project + "-";
  return v.name.startsWith(prefix) ? v.name.slice(prefix.length) : v.name.slice(0, 10);
}

function sortedVillagers() {
  return [...data.villagers].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name));
}

function propType(tool) {
  if (/^(Read|Grep|Glob|LS)$/.test(tool)) return "bookshelf";
  if (/^(Bash|PowerShell)$/.test(tool)) return "furnace";
  if (/^Web/.test(tool)) return "cartography";
  if (tool.startsWith("mcp__")) return "barrel";
  return "craft";
}

// ---------- block textures ----------
// Each block face is an 8x8 texture mapped onto an isometric face. Texture functions get texel (u, v),
// v = 0 at the top of a side face, and a per-texel random number r.

const dirt = (u, v, r) => pick(PAL.dirt, r);
const stone = (u, v, r) => pick(PAL.stone, r);
const cobble = (u, v, r) => v % 4 === 3 || (u + (v >> 2) * 3) % 5 === 4 ? PAL.mortar : pick(PAL.cobble, r);
const planksSide = (u, v, r) => v % 4 === 3 || u === ((v >> 2) % 2 ? 2 : 6) ? PAL.oakDark : pick(PAL.oak, r);
const planksTop = (u, v, r) => u % 4 === 3 ? PAL.oakDark : pick(PAL.oak, r);
const leaves = colors => (u, v, r) => r % 9 === 0 ? shade(colors[3], 0.85) : pick(colors, r);

function logTop(bark) {
  return (u, v) => {
    const d = Math.max(Math.abs(u - 3.5), Math.abs(v - 3.5));
    return d > 3 ? bark : PAL.rings[Math.floor(d) % 2];
  };
}

function shingles(colors) {
  return (u, v, r) => v % 3 === 2 || (u + Math.floor(v / 3) * 2) % 4 === 0 ? shade(colors[0], 0.8) : pick(colors, r);
}

function windowFace(lit) {
  return (u, v, r) => {
    if (u === 0 || u === 7 || v === 0 || v === 7 || u === 3 || u === 4 || v === 3 || v === 4) return PAL.oakDark;
    if (lit) return "!" + pick(PAL.glassLit, r);
    return (u + v) % 5 === 0 ? PAL.glassGlint : pick(PAL.glassDark, r);
  };
}

function doorFace(upper, lit) {
  return (u, v, r) => {
    if (u === 0 || u === 7) return PAL.doorFrame;
    if (upper && v >= 2 && v <= 4 && u >= 2 && u <= 5) return lit ? "!" + pick(PAL.glassLit, r) : pick(PAL.glassDark, r);
    if (!upper && u === 5 && v === 3) return PAL.handle;
    return u % 3 === 0 ? PAL.door[1] : PAL.door[0];
  };
}

function furnaceFace(lit, fire) {
  return (u, v, r) => {
    if (u >= 2 && u <= 5 && v >= 4 && v <= 6) return lit ? "!" + fire[(u + v + r) % 3] : "#2a2523";
    if (u >= 2 && u <= 5 && v === 3) return PAL.mortar;
    return cobble(u, v, r);
  };
}

const BLOCKS = {
  grass: { top: (u, v, r) => pick(PAL.grass, r), side: (u, v, r) => v < 2 || (v === 2 && r % 3 === 0) ? pick(PAL.grassSide, r) : pick(PAL.dirt, r) },
  dirt: { top: dirt, side: dirt },
  stone: { top: stone, side: stone },
  path: { top: (u, v, r) => pick(PAL.path, r), side: dirt },
  farmland: { top: (u, v, r) => v % 2 ? (r % 2 ? "#5e4029" : "#583c27") : (r % 3 ? "#73502f" : "#6b4a2f"), side: dirt },
  water: {
    top: (u, v, r) => (u + v * 3 + r % 4) % 11 === 0 ? "#9cc6e6" : pick(["#5a90c4", "#5288bd", "#6399cb"], r),
    side: (u, v, r) => pick(["#4a7cae", "#4475a6"], r),
  },
  cobble: { top: cobble, side: cobble },
  planks: { top: planksTop, side: planksSide },
  log: { top: logTop(PAL.bark[0]), side: (u, v, r) => pick(PAL.bark, h3(u, 7, 3) + (r % 5 === 0 ? 1 : 0)) },
  birch: { top: logTop(PAL.birch[1]), side: (u, v, r) => r % 6 === 0 || (u * 3 + v * 5) % 13 === 0 ? PAL.birchMark : pick(PAL.birch, r) },
  leaves: { top: leaves(PAL.leavesOak), side: leaves(PAL.leavesOak) },
  leavesBirch: { top: leaves(PAL.leavesBirch), side: leaves(PAL.leavesBirch) },
  leavesCherry: { top: leaves(PAL.leavesCherry), side: leaves(PAL.leavesCherry) },
  window: { top: planksTop, side: windowFace(false) },
  windowLit: { top: planksTop, side: windowFace(true) },
  doorLow: { top: planksTop, side: doorFace(false, false) },
  doorHigh: { top: planksTop, side: doorFace(true, false) },
  doorHighLit: { top: planksTop, side: doorFace(true, true) },
  craft: {
    top: (u, v, r) => u === 0 || v === 0 || u === 7 || v === 7 ? PAL.oakDark : u % 3 === 0 || v % 3 === 0 ? "#8a6136" : pick(PAL.oak, r),
    side: (u, v, r) => {
      if (v === 0) return PAL.oakDark;
      if (u >= 1 && u <= 2 && v >= 2 && v <= 4) return "#a7a7a7";
      if (u === 5 && v >= 3 && v <= 6) return "#6e4e33";
      if (u >= 4 && u <= 6 && v === 2) return "#8d8d8d";
      return planksSide(u, v, r);
    },
  },
  bookshelf: {
    top: planksTop,
    side: (u, v, r) => {
      if (v === 0 || v === 7) return pick(PAL.oak, r);
      if (v === 3 || v === 4) return PAL.oakDark;
      const book = pick(PAL.books, h3(u, v < 4 ? 1 : 2, 5));
      return v === 1 || v === 5 ? shade(book, 1.12) : book;
    },
  },
  furnace: { top: cobble, side: furnaceFace(false) },
  furnaceLitA: { top: cobble, side: furnaceFace(true, PAL.fireA) },
  furnaceLitB: { top: cobble, side: furnaceFace(true, PAL.fireB) },
  cartography: {
    top: (u, v, r) => {
      if (u === 0 || v === 0 || u === 7 || v === 7) return PAL.darkOak[0];
      if ((u === 2 && v >= 2 && v <= 5) || (v === 5 && u >= 2 && u <= 5)) return "#6b8e4e";
      if ((u + v) % 6 === 0) return "#4f7fae";
      return r % 2 ? "#e9d8a6" : "#e2cf98";
    },
    side: (u, v, r) => v % 4 === 3 ? "#3e2a1f" : pick(PAL.darkOak, r),
  },
  barrel: {
    top: (u, v, r) => {
      const d = Math.max(Math.abs(u - 3.5), Math.abs(v - 3.5));
      return d > 3 ? "#5d5d5d" : d > 2 ? "#6b4a33" : r % 2 ? "#7a583a" : "#6b4a33";
    },
    side: (u, v) => v === 1 || v === 6 ? "#5d5d5d" : u % 2 ? "#77543a" : "#6b4a33",
  },
};
for (const name of ROOF_NAMES) BLOCKS["roof_" + name] = { top: shingles(ROOFS[name]), side: shingles(ROOFS[name]) };

function renderFace(def, variant, face, level) {
  const c = document.createElement("canvas");
  c.width = 16;
  c.height = 16;
  const g = c.getContext("2d");
  const img = g.createImageData(16, 16);
  const light = face === 0 ? 1 : face === 1 ? 0.84 : 0.68;
  const n = level / NIGHT_STEPS;
  for (let sy = 0; sy < 16; sy++) {
    for (let sx = 0; sx < 16; sx++) {
      const cx = sx + 0.5, cy = sy + 0.5;
      let u, v;
      if (face === 0) {
        u = ((cx - 8) / 8 + cy / 4) / 2;
        v = (cy / 4 - (cx - 8) / 8) / 2;
      } else if (face === 1) {
        u = cx / 8;
        v = (cy - 4 - 4 * u) / 8;
      } else {
        u = (cx - 8) / 8;
        v = (cy - 8 + 4 * u) / 8;
      }
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const tu = Math.floor(u * TEX), tv = Math.floor(v * TEX);
      const r = h3(tu + face * 31, tv, variant);
      const col = face === 0 ? def.top(tu, tv, r) : def.side(tu, tv, r);
      if (!col) continue;
      const glow = col[0] === "!";
      let [R, G, B] = rgb(glow ? col.slice(1) : col);
      if (!glow) [R, G, B] = nightRGB(R * light, G * light, B * light, n);
      const i = (sy * 16 + sx) * 4;
      img.data[i] = R;
      img.data[i + 1] = G;
      img.data[i + 2] = B;
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

const faceCache = new Map();
function faceSprite(type, variant, face, level) {
  const key = type + ":" + variant + ":" + face + ":" + level;
  let c = faceCache.get(key);
  if (!c) {
    c = renderFace(BLOCKS[type], variant, face, level);
    faceCache.set(key, c);
  }
  return c;
}

// ---------- small sprites (16x24, anchored at the tile centre, 20px from the top) ----------

function flower(petal, center) {
  return p => {
    for (let y = 17; y <= 19; y++) p(8, y, "#4f8a35");
    p(9, 18, "#5f9a40");
    p(8, 14, petal);
    p(7, 15, petal);
    p(9, 15, petal);
    p(8, 16, petal);
    p(8, 15, center);
  };
}

const SPRITES = {
  poppy: flower("#d8433a", "#f0c33c"),
  dandelion: flower("#f2c641", "#e09a2a"),
  cornflower: flower("#5b7fd6", "#e8eefc"),
  allium: flower("#b07ad6", "#e1c6f2"),
  wheat: p => {
    for (const x of [3, 5, 7, 9, 11, 13]) {
      const top = 13 + ((x * 7) % 3);
      for (let y = top; y <= 19; y++) p(x, y, y < top + 3 ? (x % 4 ? "#e0bb52" : "#d4a842") : "#8a9a3e");
      p(x + (x % 4 ? 1 : -1), top + 1, "#e8c867");
    }
  },
  sprout: p => {
    for (const x of [4, 8, 12]) {
      p(x, 19, "#6e9e42");
      p(x, 18, "#7fb04c");
      p(x - 1, 17, "#8cc35a");
      p(x + 1, 17, "#8cc35a");
    }
  },
  lily: p => {
    for (const [x, y] of [[6, 19], [7, 19], [8, 19], [9, 19], [7, 18], [8, 18], [6, 20], [7, 20], [9, 20]]) p(x, y, "#4f8a35");
    p(8, 20, "#3f7a2e");
  },
  tuft: p => {
    for (const [x, top] of [[5, 17], [7, 15], [8, 16], [10, 16], [12, 18]]) {
      for (let y = top; y <= 19; y++) p(x, y, y < top + 2 ? "#9ccb66" : "#6e9e42");
    }
  },
  lamp: p => {
    for (let y = 6; y <= 19; y++) {
      p(7, y, "#6b4a33");
      p(8, y, "#553a27");
    }
    for (let x = 6; x <= 9; x++) {
      p(x, 0, "#3b3330");
      p(x, 5, "#3b3330");
    }
    for (let y = 1; y <= 4; y++) {
      p(5, y, "#3b3330");
      p(10, y, "#3b3330");
      for (let x = 6; x <= 9; x++) p(x, y, (x + y) % 3 ? "!#ffd27a" : "!#ffbf5a");
    }
  },
  sign: p => {
    for (let y = 11; y <= 19; y++) {
      p(7, y, "#6b4a33");
      p(8, y, "#553a27");
    }
    for (let x = 2; x <= 13; x++) {
      for (let y = 4; y <= 11; y++) {
        const edge = x === 2 || x === 13 || y === 4 || y === 11;
        p(x, y, edge ? "#5c3b22" : y === 7 ? "#b48a52" : (x + y) % 5 ? "#c99f62" : "#bd9457");
      }
    }
    for (let x = 4; x <= 11; x++) {
      if (x % 3) {
        p(x, 6, "#5c3b22");
        p(x, 9, "#5c3b22");
      }
    }
  },
};

const spriteCache = new Map();
function spriteImg(name, level) {
  const key = name + ":" + level;
  let c = spriteCache.get(key);
  if (!c) {
    c = document.createElement("canvas");
    c.width = 16;
    c.height = 24;
    const g = c.getContext("2d");
    SPRITES[name]((x, y, hex) => {
      g.fillStyle = tint(hex, level);
      g.fillRect(x, y, 1, 1);
    });
    spriteCache.set(key, c);
  }
  return c;
}

// ---------- building the world ----------

function buildWorld() {
  const live = new Map();
  for (const v of data.villagers) live.set(v.project_path, (live.get(v.project_path) || 0) + 1);
  const hoodMap = new Map();
  for (const h of data.houses) {
    if (!hoodMap.has(h.neighborhood)) hoodMap.set(h.neighborhood, []);
    hoodMap.get(h.neighborhood).push(h);
  }
  const order = [...hoodMap.entries()].map(([name, houses]) => {
    houses.sort((a, b) => (live.get(b.path) || 0) - (live.get(a.path) || 0) || a.project.localeCompare(b.project));
    return { name, houses, live: houses.reduce((n, h) => n + (live.get(h.path) || 0), 0) };
  }).sort((a, b) => b.live - a.live || a.name.localeCompare(b.name));

  // Each neighbourhood is a street: houses side by side along x, so they never hide each other's
  // yards. Long neighbourhoods continue on another street; streets are separated by low fields.
  const hoods = [];
  let cx = MARGIN, cy = MARGIN, maxX = 0;
  for (const hood of order) {
    for (let s = 0; s < hood.houses.length; s += HOUSES_PER_STREET) {
      const houses = hood.houses.slice(s, s + HOUSES_PER_STREET);
      const w = houses.length * PLOT_W;
      if (cx > MARGIN && cx + w > WORLD_ROW) {
        cx = MARGIN;
        cy += PLOT_D + STREET_GAP;
      }
      hoods.push({ name: s ? "" : hood.name, x0: cx, y0: cy, w, d: PLOT_D, houses });
      cx += w + HOOD_GAP;
      maxX = Math.max(maxX, cx - HOOD_GAP);
    }
  }
  const Wx = Math.max(maxX, 14) + MARGIN;
  const Wy = (hoods.length ? cy + PLOT_D : 8) + STREET_GAP + 3;
  world = { ox: Wy * 8 + 16, Wx, Wy, hoods, houses: new Map(), spots: new Map(), lights: [], chimneys: [], list: [] };
  world.width = (Wx + Wy) * 8 + 32;
  world.height = (Wx + Wy) * 4 + OY + 56;

  const blocks = new Map();
  const K = (x, y, z) => ((x + 64) * 512 + (y + 64)) * 64 + (z + 16);
  const set = (x, y, z, type) => blocks.set(K(x, y, z), { x, y, z, type });
  const has = (x, y, z) => blocks.has(K(x, y, z));
  const sprites = [];
  const cut = 2;
  const onIsland = (x, y) => x >= 0 && y >= 0 && x < Wx && y < Wy &&
    x + y >= cut && (Wx - 1 - x) + (Wy - 1 - y) >= cut && x + (Wy - 1 - y) >= cut && (Wx - 1 - x) + y >= cut;

  for (let x = 0; x < Wx; x++) {
    for (let y = 0; y < Wy; y++) {
      if (!onIsland(x, y)) continue;
      set(x, y, 0, "grass");
      if (!onIsland(x + 1, y) || !onIsland(x, y + 1)) {
        set(x, y, -1, "dirt");
        set(x, y, -2, "stone");
        if (h3(x, y, 3) % 3 === 0) set(x, y, -3, "stone");
        if (h3(x, y, 4) % 7 === 0) set(x, y, -4, "stone");
      }
    }
  }

  for (const hood of hoods) {
    if (hood.name) sprites.push({ name: "sign", x: hood.x0 - 1, y: hood.y0 + 8 });
    let previousRoof = -1;
    hood.houses.forEach((h, i) => {
      const x0 = hood.x0 + i * PLOT_W, y0 = hood.y0;
      let roof = hashStr(h.path) % ROOF_NAMES.length;
      if (roof === previousRoof) roof = (roof + 1) % ROOF_NAMES.length;  // next-door houses never match
      previousRoof = roof;
      const info = { ...h, x0, y0, live: live.get(h.path) || 0, roof: "roof_" + ROOF_NAMES[roof] };
      world.houses.set(h.path, info);
      buildHouse(info, set, sprites);
    });
    // Fields, ponds and flower gardens in front of the street: nothing tall, so the yards stay visible.
    for (const [band, offset] of [[2, 1], [6, 4]]) {
      const fy = hood.y0 + hood.d + band;
      for (let fx = hood.x0 + offset; fx + 4 <= hood.x0 + hood.w; fx += 7) {
        const r = h3(fx, fy, 21);
        const kind = r % 6 < 3 ? "field" : r % 6 < 5 ? "pond" : "garden";
        for (let x = fx; x < fx + 4; x++) {
          for (let y = fy; y < fy + 3; y++) {
            if (!onIsland(x, y) || !onIsland(x + 1, y + 1)) continue;
            if (kind === "field") {
              set(x, y, 0, "farmland");
              sprites.push({ name: h3(x, y, 2) % 5 ? "wheat" : "sprout", x, y });
            } else if (kind === "pond") {
              set(x, y, 0, "water");
              if (h3(x, y, 8) % 4 === 0) sprites.push({ name: "lily", x, y });
            } else {
              sprites.push({ name: pick(["poppy", "dandelion", "cornflower", "allium"], h3(x, y, 6)), x, y });
            }
          }
        }
      }
    }
  }
  world.focus = focusBox(hoods);

  // Villagers stand in their house's yard.
  const byHouse = new Map();
  for (const v of [...data.villagers].sort((a, b) => a.id.localeCompare(b.id))) {
    const h = world.houses.get(v.project_path);
    if (!h) continue;
    const i = byHouse.get(v.project_path) || 0;
    byHouse.set(v.project_path, i + 1);
    const spot = SPOTS[i % SPOTS.length];
    const extra = Math.floor(i / SPOTS.length) * 0.35;
    world.spots.set(v.id, {
      x: h.x0 + spot.v[0] - extra, y: h.y0 + spot.v[1] + extra,
      prop: spot.p && !extra ? [h.x0 + spot.p[0], h.y0 + spot.p[1]] : null, house: h,
    });
  }

  // Trees stay out of the streets and the fields in front of them, so they never hide a yard.
  const keepOut = (x, y) => hoods.some(h => x >= h.x0 - 2 && x <= h.x0 + h.w + 1 && y >= h.y0 - 2 && y <= h.y0 + h.d + STREET_GAP - 1);
  const inStreet = (x, y) => hoods.some(h => x >= h.x0 - 1 && x <= h.x0 + h.w && y >= h.y0 && y <= h.y0 + h.d);
  const taken = new Set(sprites.map(s => s.x + "," + s.y));
  for (let gx = 1; gx < Wx - 2; gx += 3) {
    for (let gy = 1; gy < Wy - 2; gy += 3) {
      const r = h3(gx, gy, 77);
      if (r % 100 > 58) continue;
      const x = gx + ((r >>> 8) % 2), y = gy + ((r >>> 12) % 2);
      if (!onIsland(x - 1, y - 1) || !onIsland(x + 2, y + 2) || keepOut(x, y)) continue;
      buildTree(x, y, r, set);
    }
  }
  for (let x = 0; x < Wx; x++) {
    for (let y = 0; y < Wy; y++) {
      if (!onIsland(x, y) || inStreet(x, y) || has(x, y, 1) || taken.has(x + "," + y)) continue;
      if (blocks.get(K(x, y, 0))?.type !== "grass") continue;
      const r = h3(x, y, 5);
      if (r % 11 === 0) sprites.push({ name: pick(["poppy", "dandelion", "cornflower", "allium"], r >>> 4), x, y });
      else if (r % 6 === 0) sprites.push({ name: "tuft", x, y });
    }
  }

  for (const b of blocks.values()) {
    const faces = (has(b.x, b.y, b.z + 1) ? 0 : 1) | (has(b.x, b.y + 1, b.z) ? 0 : 2) | (has(b.x + 1, b.y, b.z) ? 0 : 4);
    if (!faces) continue;
    const [ox, oy] = blockOrigin(b.x, b.y, b.z);
    world.list.push({ block: b.type, variant: h3(b.x, b.y, b.z) % 4, faces, ox, oy, depth: depthOf(b.x, b.y, b.z), cache: [] });
  }
  for (const s of sprites) {
    if (has(s.x, s.y, 1)) continue;
    const [px, py] = toWorld(s.x + 0.5, s.y + 0.5, 1);
    world.list.push({ sprite: s.name, ox: px - 8, oy: py - 20, depth: depthOf(s.x, s.y, 1) + 0.5 });
  }
  world.list.sort((a, b) => a.depth - b.depth);
}

// The streets' bounding box in world pixels, roofs included: what "Fit" frames.
function focusBox(hoods) {
  if (!hoods.length) return { x0: 0, y0: 0, x1: world.width, y1: world.height };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const h of hoods) {
    for (const [x, y] of [[h.x0 - 1, h.y0], [h.x0 + h.w, h.y0], [h.x0 - 1, h.y0 + h.d], [h.x0 + h.w, h.y0 + h.d]]) {
      for (const z of [0, 9]) {
        const [px, py] = toWorld(x, y, z);
        x0 = Math.min(x0, px);
        y0 = Math.min(y0, py);
        x1 = Math.max(x1, px);
        y1 = Math.max(y1, py);
      }
    }
  }
  return { x0: x0 - 16, y0: y0 - 16, x1: x1 + 16, y1: y1 + 24 };
}

function buildHouse(info, set, sprites) {
  const { x0, y0 } = info;
  const lit = info.live > 0;
  const fx0 = x0 + 1, fx1 = x0 + 5, fy0 = y0 + 1, fy1 = y0 + 4, door = x0 + 3;
  for (let x = fx0; x <= fx1; x++) {
    for (let y = fy0; y <= fy1; y++) {
      for (let z = 1; z <= 3; z++) {
        const corner = (x === fx0 || x === fx1) && (y === fy0 || y === fy1);
        let type = corner ? "log" : z === 1 ? "cobble" : "planks";
        const frontWindow = y === fy1 && (x === fx0 + 1 || x === fx1 - 1);
        const sideWindow = x === fx1 && y > fy0 && y < fy1;
        if (!corner && z === 2 && (frontWindow || sideWindow)) {
          type = lit ? "windowLit" : "window";
          if (lit) world.lights.push(frontWindow ? { x: x + 0.5, y: y + 1, z: 2.5, r: 16 } : { x: x + 1, y: y + 0.5, z: 2.5, r: 16 });
        }
        if (x === door && y === fy1 && z <= 2) type = z === 1 ? "doorLow" : lit ? "doorHighLit" : "doorHigh";
        set(x, y, z, type);
      }
    }
  }
  for (let k = 0; k < 3; k++) {
    for (let x = fx0 - 1; x <= fx1 + 1; x++) {
      for (let y = fy0 - 1 + k; y <= fy1 + 1 - k; y++) set(x, y, 4 + k, info.roof);
    }
  }
  const chx = fx1 - 1, chy = fy0;
  for (let z = 4; z <= 7; z++) set(chx, chy, z, "cobble");
  world.chimneys.push({ path: info.path, x: chx + 0.5, y: chy + 0.5, z: 8 });
  for (let x = x0; x < x0 + PLOT_W; x++) set(x, y0 + 9, 0, "path");
  for (let y = fy1 + 1; y <= y0 + 8; y++) set(door, y, 0, "path");
  sprites.push({ name: "lamp", x: x0, y: y0 + 8 });
  world.lights.push({ x: x0 + 0.5, y: y0 + 8.5, z: 3.1, r: 24 });
  for (const [dx, dy] of [[0, 6], [0, 7], [7, 8]]) {
    const r = h3(x0 + dx, y0 + dy, 11);
    if (r % 3) sprites.push({ name: pick(["poppy", "dandelion", "cornflower", "allium", "tuft"], r >>> 3), x: x0 + dx, y: y0 + dy });
  }
}

function buildTree(x, y, r, set) {
  const kind = r % 20 < 12 ? "oak" : r % 20 < 17 ? "birch" : "cherry";
  const trunk = kind === "birch" ? "birch" : "log";
  const leaf = kind === "oak" ? "leaves" : kind === "birch" ? "leavesBirch" : "leavesCherry";
  const top = 3 + ((r >>> 4) % 2);
  for (let z = 1; z <= top; z++) set(x, y, z, trunk);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx || dy) set(x + dx, y + dy, top, leaf);
      set(x + dx, y + dy, top + 1, leaf);
    }
  }
  for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) set(x + dx, y + dy, top + 2, leaf);
}

// ---------- drawing ----------

function fill(x, y, w, h, hex, level, alpha = 1) {
  ctx.fillStyle = tint(hex, level, alpha);
  ctx.fillRect(x, y, w, h);
}

function drawBlock(type, x, y, z, level) {
  const [ox, oy] = blockOrigin(x, y, z);
  for (let f = 0; f < 3; f++) ctx.drawImage(faceSprite(type, 0, f, level), ox, oy);
}

function drawVillagerSprite(sx, sy, lk, sleeping, level) {
  ctx.fillStyle = "rgba(0,0,0,0.2)";
  ctx.fillRect(sx - 4, sy - 1, 8, 2);
  fill(sx - 3, sy - 8, 6, 8, lk.robe, level);
  fill(sx - 3, sy - 1, 6, 1, lk.robeDark, level);
  fill(sx - 4, sy - 7, 8, 2, lk.robeDark, level);
  fill(sx - 1, sy - 7, 2, 1, lk.skin, level);
  fill(sx - 3, sy - 14, 6, 6, lk.skin, level);
  fill(sx - 3, sy - 14, 6, 1, lk.hair, level);
  if (lk.hat) {
    fill(sx - 4, sy - 15, 8, 1, lk.hat, level);
    fill(sx - 3, sy - 16, 6, 1, lk.hat, level);
  }
  fill(sx - 3, sy - 12, 6, 1, "#3b2a20", level);
  if (sleeping) {
    fill(sx - 3, sy - 11, 2, 1, lk.skinDark, level);
    fill(sx + 1, sy - 11, 2, 1, lk.skinDark, level);
  } else {
    fill(sx - 3, sy - 11, 1, 1, "#f5f1e8", level);
    fill(sx - 2, sy - 11, 1, 1, "#3f8f3f", level);
    fill(sx + 1, sy - 11, 1, 1, "#3f8f3f", level);
    fill(sx + 2, sy - 11, 1, 1, "#f5f1e8", level);
  }
  fill(sx - 1, sy - 11, 2, 4, lk.skinDark, level);
}

function drawBaby(x, y, lk, step, level) {
  const [sx, py] = toWorld(x + 0.5, y + 0.5, 1);
  const sy = py - step;
  ctx.fillStyle = "rgba(0,0,0,0.18)";
  ctx.fillRect(sx - 3, py - 1, 6, 1);
  fill(sx - 2, sy - 4, 4, 4, lk.robe, level);
  fill(sx - 3, sy - 3, 6, 1, lk.robeDark, level);
  fill(sx - 2, sy - 9, 4, 5, lk.skin, level);
  fill(sx - 2, sy - 9, 4, 1, lk.hair, level);
  fill(sx - 2, sy - 7, 1, 1, "#3f8f3f", level);
  fill(sx + 1, sy - 7, 1, 1, "#3f8f3f", level);
  fill(sx - 1, sy - 7, 2, 2, lk.skinDark, level);
}

const GLYPHS = {
  "!": [".#.", ".#.", ".#.", "...", ".#."],
  "?": ["##.", "..#", ".#.", "...", ".#."],
};

function drawBubble(x, y, glyph, level) {
  fill(x, y + 1, 9, 6, "!#3b2f2a", level);
  fill(x + 1, y, 7, 8, "!#3b2f2a", level);
  fill(x + 1, y + 1, 7, 6, "!#fffaf0", level);
  fill(x + 2, y + 8, 2, 1, "!#3b2f2a", level);
  fill(x + 2, y + 7, 1, 1, "!#fffaf0", level);
  const color = glyph === "!" ? "!#d9452b" : "!#c98a12";
  GLYPHS[glyph].forEach((row, r) => [...row].forEach((c, i) => {
    if (c === "#") fill(x + 3 + i, y + 1 + r, 1, 1, color, level);
  }));
}

function drawZ(x, y, alpha) {
  ctx.fillStyle = `rgba(240,244,250,${alpha.toFixed(2)})`;
  for (const [dx, dy] of [[0, 0], [1, 0], [2, 0], [2, 1], [1, 2], [0, 3], [1, 3], [2, 3]]) ctx.fillRect(Math.round(x) + dx, Math.round(y) + dy, 1, 1);
}

function drawVillager(v, spot, t, seed, level) {
  const [sx, sy] = toWorld(spot.x + 0.5, spot.y + 0.5, 1);
  if (v.id === selectedId || v.id === hoverId) {
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([dx, dy]) => toWorld(spot.x + dx, spot.y + dy, 1));
    ctx.beginPath();
    corners.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fillStyle = v.id === selectedId ? "rgba(255,233,168,0.45)" : "rgba(255,255,255,0.25)";
    ctx.fill();
    if (v.id === selectedId) {
      ctx.strokeStyle = "#ffe9a8";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }
  let bob = 0;
  if (v.state === "working") bob = Math.floor(t * 4 + seed * 4) % 2 ? -1 : 0;
  if (v.state === "waiting") bob = -Math.round(Math.abs(Math.sin(t * 5)) * 3);
  drawVillagerSprite(sx, sy + bob, look(v), v.state === "idle", level);
  // Bubbles are drawn in a last pass so nothing in front can hide a villager who needs you.
  if (v.state === "waiting") {
    bubbles.push({ x: sx + 3, y: sy + bob - 25 - (Math.floor(t * 3) % 2), glyph: "!" });
    dynLights.push({ x: spot.x + 0.5, y: spot.y + 0.5, z: 2, r: 20 + Math.sin(t * 4) * 3, always: true });
  } else if (v.state === "asking") {
    bubbles.push({ x: sx + 3, y: sy - 25 - (Math.floor(t * 2) % 2), glyph: "?" });
  } else if (v.state === "idle") {
    for (let i = 0; i < 2; i++) {
      const p = (t * 0.3 + seed + i * 0.5) % 1;
      drawZ(sx + 3 + p * 5, sy - 17 - p * 10, 1 - p);
    }
  }
  hits.push({ id: v.id, x: sx - 6, y: sy - 18, w: 12, h: 20 });
}

function drawProp(type, prop, spot, t, level) {
  const [x, y] = prop;
  const block = type === "furnace" ? (Math.floor(t * 7) % 2 ? "furnaceLitA" : "furnaceLitB") : type;
  drawBlock(block, x, y, 1, level);
  const [cx, cy] = toWorld(x + 0.5, y + 0.5, 2);
  const tick = Math.floor(t * 6);
  if (type === "craft") {
    if (tick % 3 === 0) {
      fill(cx - 3 + (tick % 5), cy - 3, 1, 1, "!#fff3b0", level);
      fill(cx + 2 - (tick % 4), cy - 5, 1, 1, "!#ffd27a", level);
    }
  } else if (type === "bookshelf") {
    const [vx, vy] = toWorld(spot.x + 0.5, spot.y + 0.5, 1);
    for (let i = 0; i < 3; i++) {
      const p = (t * 0.5 + i / 3) % 1;
      const px = cx + (vx - cx) * p, py = cy - 4 + (vy - 14 - cy + 4) * p - Math.sin(p * Math.PI) * 6;
      fill(px, py, 1, 1, i % 2 ? "!#b9a3ff" : "!#8fd3ff", level, 1 - p * 0.6);
    }
  } else if (type === "furnace") {
    dynLights.push({ x: x + 0.5, y: y + 1, z: 1.4, r: 18 });
    for (let i = 0; i < 3; i++) {
      const p = (t * 0.6 + i / 3) % 1;
      fill(cx - 1 + Math.sin(p * 6 + i) * 2, cy - 2 - p * 14, 2, 2, "#d9d4cc", level, 0.75 * (1 - p));
    }
  } else if (type === "cartography") {
    const p = (t * 0.7) % 1;
    fill(cx - 1, cy - 2 - p * 8, 2, 1, "!#9fd8a6", level, 1 - p);
  } else if (type === "barrel") {
    const p = (t * 0.8) % 1;
    fill(cx - 1, cy - 3 - Math.sin(p * Math.PI) * 9, 3, 2, "!#fdf6e3", level, p < 0.9 ? 1 : 0);
  }
}

function dynamicItems(t, level) {
  const items = [];
  for (const v of data.villagers) {
    const spot = world.spots.get(v.id);
    if (!spot) continue;
    const seed = (hashStr(v.id) % 997) / 997;
    if (v.state === "working" && spot.prop) {
      const type = propType(v.tool || "");
      items.push({ depth: depthOf(spot.prop[0], spot.prop[1], 1) + 0.2, draw: () => drawProp(type, spot.prop, spot, t + seed * 3, level) });
    }
    items.push({ depth: depthOf(spot.x, spot.y, 1) + 0.6, draw: () => drawVillager(v, spot, t, seed, level) });
    const n = Math.min(v.helpers || 0, 4);
    for (let i = 0; i < n; i++) {
      const phase = (t * 0.22 + i * 0.41 + seed) % 2;
      const p = phase < 1 ? phase : 2 - phase;
      const hx = spot.x - 1 + p * 3, hy = spot.y + 1 + (i % 2) * 0.4;
      items.push({ depth: depthOf(hx, hy, 1) + 0.6, draw: () => drawBaby(hx, hy, look(v), Math.floor(t * 6 + i) % 2, level) });
    }
  }
  return items.sort((a, b) => a.depth - b.depth);
}

function mixRGB(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

function drawSky(W, H, t, night) {
  const top = mixRGB([160, 212, 230], [24, 30, 58], night), bottom = mixRGB([248, 232, 200], [58, 48, 86], night);
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, `rgb(${top})`);
  g.addColorStop(1, `rgb(${bottom})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  if (night > 0.3) {
    for (let i = 0; i < 70; i++) {
      const h = h3(i, 1, 2);
      if ((t * 1.5 + i) % 7 < 0.6) continue;
      ctx.fillStyle = `rgba(255,248,220,${(night * 0.8).toFixed(2)})`;
      ctx.fillRect(h % W, (h >>> 10) % Math.max(1, Math.floor(H * 0.7)), 2, 2);
    }
  }
  for (let i = 0; i < 6; i++) {
    const h = h3(i, 9, 9);
    const w = 70 + (h % 90), y = 24 + ((h >>> 8) % Math.max(1, Math.floor(H * 0.55)));
    const x = ((h % 997) + t * (5 + ((h >>> 16) % 6))) % (W + w * 2) - w;
    ctx.fillStyle = `rgba(255,255,255,${(0.7 - 0.5 * night).toFixed(2)})`;
    ctx.fillRect(Math.round(x), y, w, 14);
    ctx.fillRect(Math.round(x + w * 0.2), y - 8, Math.round(w * 0.5), 8);
  }
}

function drawGlows(night) {
  ctx.globalCompositeOperation = "lighter";
  const lights = night > 0.05 ? world.lights.concat(dynLights) : dynLights.filter(l => l.always);
  for (const l of lights) {
    const [x, y] = toWorld(l.x, l.y, l.z);
    const strength = l.always ? Math.max(0.22, 0.3 * night) : 0.22 * night;
    const g = ctx.createRadialGradient(x, y, 1, x, y, l.r);
    g.addColorStop(0, `rgba(255,196,120,${strength.toFixed(3)})`);
    g.addColorStop(1, "rgba(255,196,120,0)");
    ctx.fillStyle = g;
    ctx.fillRect(x - l.r, y - l.r, l.r * 2, l.r * 2);
  }
  ctx.globalCompositeOperation = "source-over";
}

function drawSmoke(t, level) {
  for (const ch of world.chimneys) {
    if (!workingHouses.has(ch.path)) continue;
    const [x, y] = toWorld(ch.x, ch.y, ch.z);
    for (let i = 0; i < 5; i++) {
      const p = (t * 0.3 + i / 5) % 1;
      const size = 2 + Math.round(p * 2);
      fill(x - 1 + Math.sin(p * 5 + i) * 3, y - 2 - p * 26, size, size, "#e6e1d8", level, 0.8 * (1 - p));
    }
  }
}

function tag(text, x, y, { bg = "rgba(28,22,18,0.62)", fg = "#ffffff", size = 11, border = null } = {}) {
  ctx.font = `600 ${size}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const w = Math.ceil(ctx.measureText(text).width) + 10, h = size + 7;
  const x0 = Math.round(x - w / 2), y0 = Math.round(y - h / 2);
  ctx.fillStyle = bg;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x0, y0, w, h, 3);
  else ctx.rect(x0, y0, w, h);
  ctx.fill();
  if (border) {
    ctx.strokeStyle = border;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  ctx.fillStyle = fg;
  ctx.fillText(text, Math.round(x), Math.round(y) + 1);
}

function toScreen(x, y, z) {
  const [wx, wy] = toWorld(x, y, z);
  return [wx * view.zoom + view.x, wy * view.zoom + view.y];
}

function drawLabels() {
  const z = view.zoom;
  for (const hood of world.hoods) {
    if (!hood.name) continue;
    const [x, y] = toScreen(hood.x0 - 0.5, hood.y0 + 8.5, 1);
    tag(hood.name, x, y - 22 * z - 10, { bg: "#8a5a33", fg: "#fff3d6", size: 12, border: "#5c3b22" });
  }
  const chars = Math.max(6, Math.floor((60 * z) / 7));
  for (const h of world.houses.values()) {
    const [x, y] = toScreen(h.x0 + 3.5, h.y0 + 3, 7.2);
    const name = h.project.length > chars ? h.project.slice(0, chars - 1) + "…" : h.project;
    tag(name, x, y - 10, { fg: h.live ? "#ffffff" : "rgba(255,255,255,0.6)" });
  }
  if (z >= 2) {
    for (const v of data.villagers) {
      const spot = world.spots.get(v.id);
      if (!spot) continue;
      const [x, y] = toScreen(spot.x + 0.5, spot.y + 0.5, 1);
      const fg = v.state === "waiting" ? "#ffb27a" : v.state === "asking" ? "#ffe27a" : "#ffffff";
      tag(shortName(v), x, y + 6 * z, { size: 10, fg, bg: v.id === selectedId ? "rgba(92,59,34,0.9)" : "rgba(28,22,18,0.55)" });
    }
  }
}

function render(now) {
  requestAnimationFrame(render);
  if (now - lastFrame < FRAME_MS) return;
  lastFrame = now;
  const t = now / 1000;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  const night = nightness();
  const level = Math.round(night * NIGHT_STEPS);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawSky(W, H, t, night);
  if (!world) return;

  const z = view.zoom;
  ctx.setTransform(dpr * z, 0, 0, dpr * z, Math.round(view.x * dpr), Math.round(view.y * dpr));
  ctx.imageSmoothingEnabled = false;
  const x0 = -view.x / z - 24, y0 = -view.y / z - 40, x1 = x0 + W / z + 48, y1 = y0 + H / z + 80;
  hits = [];
  dynLights = [];
  bubbles = [];
  const dyn = dynamicItems(t, level);
  let di = 0;
  for (const item of world.list) {
    while (di < dyn.length && dyn[di].depth <= item.depth) dyn[di++].draw();
    if (item.ox > x1 || item.ox + 16 < x0 || item.oy > y1 || item.oy + 24 < y0) continue;
    if (item.sprite) {
      ctx.drawImage(spriteImg(item.sprite, level), item.ox, item.oy);
      continue;
    }
    let faces = item.cache[level];
    if (!faces) {
      faces = item.cache[level] = [0, 1, 2].map(f => (item.faces & (1 << f) ? faceSprite(item.block, item.variant, f, level) : null));
    }
    for (const face of faces) if (face) ctx.drawImage(face, item.ox, item.oy);
  }
  while (di < dyn.length) dyn[di++].draw();
  drawSmoke(t, level);
  drawGlows(night);
  for (const b of bubbles) drawBubble(b.x, b.y, b.glyph, level);

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawLabels();
  if (loaded && !data.villagers.length) {
    tag("The village is asleep: no live Claude Code sessions", W / 2, 28, { size: 12 });
  }
}

// ---------- camera ----------

function zoomLevels() {
  const dpr = window.devicePixelRatio || 1;
  return [1, 1.5, 2, 2.5, 3, 4, 5, 6].filter(z => Math.abs(z * dpr - Math.round(z * dpr)) < 1e-6);
}

function fitView() {
  if (!world) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const levels = zoomLevels();
  const f = world.focus, fw = f.x1 - f.x0, fh = f.y1 - f.y0;
  let zoom = levels[0];
  for (const z of levels) if (fw * z <= W - 24 && fh * z <= H - 24) zoom = z;
  view.zoom = zoom;
  view.x = Math.round(W / 2 - (f.x0 + fw / 2) * zoom);
  view.y = Math.round(H / 2 - (f.y0 + fh / 2) * zoom);
}

function renderSkyButton() {
  document.getElementById("sky").textContent = { auto: "Sky: auto", day: "Sky: day", night: "Sky: night" }[skyMode];
}

function zoomAt(cx, cy, step) {
  const levels = zoomLevels();
  let i = levels.findIndex(z => z >= view.zoom - 1e-6);
  if (i < 0) i = levels.length - 1;
  const next = levels[Math.max(0, Math.min(levels.length - 1, i + step))];
  if (next === view.zoom) return;
  const wx = (cx - view.x) / view.zoom, wy = (cy - view.y) / view.zoom;
  view.zoom = next;
  view.x = Math.round(cx - wx * next);
  view.y = Math.round(cy - wy * next);
  userMoved = true;
}

function villagerAt(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const wx = (clientX - rect.left - view.x) / view.zoom, wy = (clientY - rect.top - view.y) / view.zoom;
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i];
    if (wx >= h.x && wx <= h.x + h.w && wy >= h.y && wy <= h.y + h.h) return h.id;
  }
  return null;
}

let drag = null;
canvas.addEventListener("pointerdown", e => {
  drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener("pointermove", e => {
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (drag.moved) {
      view.x = Math.round(drag.vx + dx);
      view.y = Math.round(drag.vy + dy);
      userMoved = true;
      canvas.classList.add("dragging");
    }
    return;
  }
  hoverId = villagerAt(e.clientX, e.clientY);
  canvas.classList.toggle("pointing", Boolean(hoverId));
});
canvas.addEventListener("pointerup", e => {
  if (drag && !drag.moved) select(villagerAt(e.clientX, e.clientY));
  drag = null;
  canvas.classList.remove("dragging");
});
canvas.addEventListener("pointerleave", () => {
  hoverId = null;
});
canvas.addEventListener("wheel", e => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  zoomAt(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1 : -1);
}, { passive: false });
document.getElementById("zoom-in").addEventListener("click", () => zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, 1));
document.getElementById("zoom-out").addEventListener("click", () => zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, -1));
document.getElementById("zoom-fit").addEventListener("click", () => {
  userMoved = false;
  fitView();
});
document.getElementById("sky").addEventListener("click", () => {
  skyMode = SKY_MODES[(SKY_MODES.indexOf(skyMode) + 1) % SKY_MODES.length];
  try {
    localStorage.setItem("village-sky", skyMode);
  } catch (error) {
    // Private windows can refuse storage; the toggle still works for this visit.
  }
  renderSkyButton();
});
renderSkyButton();
new ResizeObserver(() => {
  if (!userMoved) fitView();
}).observe(wrap);

// ---------- side panel ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toolText(v) {
  if (!v.tool) return "";
  const name = v.tool.startsWith("mcp__") ? v.tool.split("__").slice(1).join(" › ") : v.tool;
  return v.tool_detail ? `${name}: ${v.tool_detail}` : name;
}

function renderRoster() {
  const list = sortedVillagers();
  const key = JSON.stringify(list.map(v => [v.id, v.name, v.state, v.project, v.title, v.tool, v.tool_detail]));
  if (key === lastRoster) return;
  lastRoster = key;
  if (!list.length) {
    roster.replaceChildren(el("li", "empty", loaded ? "No live Claude Code sessions right now." : "Loading…"));
    return;
  }
  roster.replaceChildren(...list.map(v => {
    const li = el("li");
    const button = el("button", "villager" + (v.id === selectedId ? " selected" : ""));
    button.type = "button";
    button.dataset.id = v.id;
    button.dataset.state = v.state;
    const dot = el("span", "dot");
    dot.dataset.state = v.state;
    const doing = v.state === "working" ? toolText(v) : STATE_LABEL[v.state];
    button.append(dot, el("strong", "", v.name), el("span", "meta", [v.project, doing].filter(Boolean).join(" · ")));
    if (v.title) button.append(el("span", "title", v.title));
    button.addEventListener("click", () => select(v.id === selectedId ? null : v.id, true));
    li.append(button);
    return li;
  }));
}

function renderDetails() {
  const v = data.villagers.find(x => x.id === selectedId);
  if (!v) {
    details.hidden = true;
    return;
  }
  details.hidden = false;
  const chip = el("span", "chip", STATE_LABEL[v.state]);
  chip.dataset.state = v.state;
  const rows = [
    ["Working on", v.title],
    ["Project", v.display_path],
    ["Branch", v.branch],
    [v.state === "working" || v.state === "waiting" ? "Doing" : "Last tool", toolText(v)],
    ["Helpers", v.helpers ? `${v.helpers} subagent${v.helpers > 1 ? "s" : ""} active` : ""],
    ["Why", v.reason],
    ["Last activity", v.last_active ? ago(v.last_active) : ""],
    ["Started", v.started_at ? ago(v.started_at) : ""],
    ["Session", [v.kind, v.entrypoint].filter(Boolean).join(" · ")],
  ].filter(([, value]) => value);
  const dl = el("dl");
  for (const [name, value] of rows) dl.append(el("dt", "", name), el("dd", "", value));
  details.replaceChildren(el("h3", "", v.name), chip, dl);
}

function renderSummary() {
  if (!online) {
    summary.textContent = "Can't reach the village server. Is server.py still running?";
    summary.classList.add("offline");
    document.title = "Agent Village (offline)";
    return;
  }
  summary.classList.remove("offline");
  const count = s => data.villagers.filter(v => v.state === s).length;
  const needs = count("waiting") + count("asking");
  const parts = [];
  if (count("waiting")) parts.push(`${count("waiting")} need${count("waiting") === 1 ? "s" : ""} you`);
  if (count("asking")) parts.push(`${count("asking")} asked something`);
  parts.push(`${count("working")} working`, `${count("idle")} idle`);
  summary.textContent = data.villagers.length ? parts.join(" · ") : "Nobody is awake right now.";
  document.title = (needs ? `(${needs}) ` : "") + "Agent Village";
}

function centerOn(id) {
  const spot = world && world.spots.get(id);
  if (!spot) return;
  const [wx, wy] = toWorld(spot.x + 0.5, spot.y + 0.5, 1);
  view.x = Math.round(canvas.clientWidth / 2 - wx * view.zoom);
  view.y = Math.round(canvas.clientHeight / 2 - (wy - 10) * view.zoom);
  userMoved = true;
}

function select(id, pan = false) {
  selectedId = id;
  for (const button of roster.querySelectorAll(".villager")) button.classList.toggle("selected", button.dataset.id === id);
  if (id && pan) centerOn(id);
  renderDetails();
}

async function poll() {
  try {
    const response = await fetch("/api/village", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    data = await response.json();
    online = true;
    loaded = true;
    if (selectedId && !data.villagers.some(v => v.id === selectedId)) selectedId = null;
    workingHouses = new Set(data.villagers.filter(v => v.state === "working").map(v => v.project_path));
    const live = data.villagers.map(v => v.id + "@" + v.project_path).sort();
    const key = JSON.stringify([data.houses.map(h => h.path), live]);
    if (key !== worldKey) {
      const first = !world;
      worldKey = key;
      buildWorld();
      if (first || !userMoved) fitView();
    }
    renderRoster();
    renderDetails();
  } catch (error) {
    online = false;
  }
  renderSummary();
  setTimeout(poll, POLL_MS);
}

requestAnimationFrame(render);
poll();
