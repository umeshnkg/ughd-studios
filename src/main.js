import * as THREE from 'three';
import gsap from 'gsap';
import { projects, describe, filterTags, labels } from './data.js';
import { initAudio, playTick, duckMusic, unduckMusic } from './audio.js';
import { initLeadForm } from './leadform.js';
import { initPages, isPageOpen } from './pages.js';
import { initNavPill } from './navpill.js';
// VR is lazy-loaded below — only headset/secure-context browsers ever fetch
// the (heavy) WebXR module graph, keeping it out of the gallery's first load.

// ============================================================
// Device capability flags — drive both quality tuning (low-end
// phones get a lighter render path) and asset selection. Desktop
// with a fine pointer is unaffected, so the look is identical there.
// ============================================================
const mq = (q) => window.matchMedia(q).matches;
const COARSE_POINTER = mq('(pointer: coarse)');
const LOW_CORES = (navigator.hardwareConcurrency || 8) <= 4;
const SMALL_SCREEN = Math.min(window.innerWidth, window.innerHeight) <= 700;
const REDUCED_MOTION = mq('(prefers-reduced-motion: reduce)');
const conn = navigator.connection || {};
const SLOW_NET = conn.saveData === true || /(^|-)(2g|3g)$/.test(conn.effectiveType || '');
// a lighter render path: fewer blur taps, lower DPR, no MSAA, no hover haze
const LOW_END = COARSE_POINTER || LOW_CORES || SMALL_SCREEN;
const BLUR_TAPS = LOW_END ? 8 : 24;
const RT_SAMPLES = LOW_END ? 0 : 4;
// use the lighter @sm thumbnail tier on small screens or constrained links
const USE_SM = SLOW_NET || SMALL_SCREEN;
const DPR_RAW = window.devicePixelRatio || 1;
// A coarse pointer alone marks even flagship phones as low-end, leaving
// their GPU headroom (and screen resolution) unused. Treat high-DPR touch
// devices (modern phones, DPR ≥ 2.5) as capable — render sharper and paint
// larger card textures — while low-DPR / older devices keep the light path.
const HI_DPR = COARSE_POINTER && DPR_RAW >= 2.5;

// ============================================================
// Constants
// ============================================================
// The gallery is a flat, uniform grid of cards that wraps seamlessly on
// both axes — the sphere-like look comes entirely from a fisheye post
// pass (barrel distortion + edge blur), the way phantom.land does it.
const TILE_W = 3.2;
const TILE_H = 2.875; // matches the 1024×920 card texture ratio
const GAP = 0; // tiles butt up against each other — one solid plane
const STEP_X = TILE_W + GAP;
const STEP_Y = TILE_H + GAP;
// Grid dimensions are fitted to the viewport (see computeGridSize below):
// desktop keeps a generous 12×12; phones use the minimum that still wraps
// without a seam — far fewer tiles/draw calls — and rebuild on rotation.
let COLS, ROWS, WRAP_W, WRAP_H;

const CAM_Z = 11.0;
const FOV = 50;
const ZOOM_Z = 4.4; // dolly distance when a card opens

// The FOV is vertical, so a fixed CAM_Z keeps a constant number of ROWS
// in view — on narrow/portrait screens that leaves barely one giant
// column visible. Push the camera back until a minimum grid WIDTH fits.
// Touch screens show fewer, larger columns (~2.4 vs 3.4) so the card type
// is legible and each tile gets more pixels — a slightly more zoomed-in,
// immersive feel on phones.
const MIN_VISIBLE_W = STEP_X * (COARSE_POINTER ? 2.4 : 3.4);

function restZ() {
  const aspect = window.innerWidth / window.innerHeight;
  const halfTan = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
  return Math.max(CAM_Z, MIN_VISIBLE_W / (2 * halfTan * aspect));
}

// keep the card's apparent size during the open-zoom consistent too
function zoomZ() {
  return ZOOM_Z * (restZ() / CAM_Z);
}

// Size the grid to the current viewport: enough tiles to cover the visible
// frustum (the corners are pinned by the lens, so they see the full,
// un-magnified extent) plus a one-tile wrap margin so the seam never enters
// view. Desktop keeps a fixed 12×12; phones get the minimum — which differs
// per orientation, so the grid is rebuilt when these change (see resize).
function computeGridSize() {
  if (!COARSE_POINTER) return { cols: 12, rows: 12 };
  const aspect = window.innerWidth / window.innerHeight;
  const halfTan = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
  const z = Math.max(CAM_Z, MIN_VISIBLE_W / (2 * halfTan * aspect));
  const visW = 2 * z * halfTan * aspect;
  const visH = 2 * z * halfTan;
  const clamp = (n) => Math.max(4, Math.min(12, n));
  return {
    cols: clamp(Math.ceil(visW / STEP_X) + 1),
    rows: clamp(Math.ceil(visH / STEP_Y) + 1),
  };
}

function applyGridSize() {
  const g = computeGridSize();
  COLS = g.cols;
  ROWS = g.rows;
  WRAP_W = COLS * STEP_X;
  WRAP_H = ROWS * STEP_Y;
}
applyGridSize();

const LENS_K = 0.11; // barrel distortion strength
const LENS_BLUR = 0.014; // edge blur radius (uv units)
const LENS_DIM = 0.32; // edge darkening

const LERP = 0.075; // lenis-style easing factor
const THROW = 14; // inertia multiplier (frames of velocity)

// mouse parallax — cursor left → grid drifts right
const PARA_X = 0.5; // world units at screen edge
const PARA_Y = 0.36;
const PARA_LERP = 0.045;

const TEX_W = 1024;
const TEX_H = 920;
// Mobile paints each card below native res to cut texture memory + upload.
// High-DPR phones (capable) get 0.75 so the small type + artwork stay
// crisp on a 3× panel; lower-DPR mobile keeps 0.5; desktop stays 1×. All
// paint math stays in the 1024×920 design space — a one-off ctx.scale()
// on the smaller canvas handles the rest.
const TEX_SCALE = HI_DPR ? 0.75 : LOW_END ? 0.5 : 1;

// grid hairline — a card is ~400 screen px wide, so 4 texture px ≈ 1.5 px
const GRID_LINE = 4;
const GRID_LINE_COLOR = 'rgba(255, 255, 255, 0.32)';

// ============================================================
// Scene setup
// ============================================================
const canvas = document.getElementById('scene');

// Reliability: if WebGL can't initialise, show a static thumbnail grid
// instead of a blank canvas. Nav links are real <a href>, so the site
// stays usable without the gallery JS.
function buildStaticFallback() {
  document.getElementById('loader')?.remove();
  canvas.style.display = 'none';
  const grid = document.createElement('div');
  grid.className = 'fallback-grid';
  grid.innerHTML = projects
    .map((p) => {
      const watch = p.vimeo
        ? `https://vimeo.com/${p.vimeo}`
        : p.youtube
          ? `https://www.youtube.com/watch?v=${p.youtube}`
          : null;
      return `<a class="fallback-card" href="${watch || p.img}"${watch ? ' target="_blank" rel="noopener"' : ''}>
        <picture>
          <source srcset="/thumbs/opt/${p.slug}.avif" type="image/avif" />
          <source srcset="/thumbs/opt/${p.slug}.webp" type="image/webp" />
          <img src="${p.img}" alt="${p.client} — ${p.title}" loading="lazy" />
        </picture>
        <span class="fallback-card__meta"><b>${p.client}</b> ${p.title}</span>
      </a>`;
    })
    .join('');
  document.body.appendChild(grid);
}

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: !LOW_END });
} catch (err) {
  console.warn('WebGL unavailable — using static fallback grid.', err);
  buildStaticFallback();
  throw err; // halt the gallery module; chrome nav still works via <a href>
}
// Rendering at half the device resolution on a 3× phone reads as a blurry,
// shimmery upscale (and makes the thin grid lines flicker while panning).
// Cap capable phones at 2 — still eases fill-rate vs native 3× — and leave
// genuinely low-DPR / weak devices at 1.5.
const DPR = Math.min(DPR_RAW, HI_DPR ? 2 : LOW_END ? 1.5 : 2);
renderer.setPixelRatio(DPR);
renderer.setSize(window.innerWidth, window.innerHeight);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);

const camera = new THREE.PerspectiveCamera(
  FOV,
  window.innerWidth / window.innerHeight,
  0.1,
  100
);
// view = camera rest position; parallax is added on top each frame so
// gsap can tween view during the open/close zoom without fighting it
const view = { x: 0, y: 0, z: restZ() };
camera.position.set(view.x, view.y, view.z);

// ============================================================
// Fisheye lens post pass — scene renders into a target, then a
// fullscreen quad warps it: center magnified, edges compressed
// and blurred, so the flat grid reads as the inside of a sphere.
// ============================================================
const lens = {
  k: { value: LENS_K },
  blur: { value: LENS_BLUR },
  dim: { value: LENS_DIM },
  aspect: { value: window.innerWidth / window.innerHeight },
};

function makeRenderTarget() {
  return new THREE.WebGLRenderTarget(
    Math.floor(window.innerWidth * DPR),
    Math.floor(window.innerHeight * DPR),
    { samples: RT_SAMPLES }
  );
}
let sceneRT = makeRenderTarget();

const postScene = new THREE.Scene();
const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const postMaterial = new THREE.ShaderMaterial({
  depthTest: false,
  depthWrite: false,
  uniforms: {
    tDiffuse: { value: sceneRT.texture },
    uK: lens.k,
    uBlur: lens.blur,
    uDim: lens.dim,
    uAspect: lens.aspect,
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uK;
    uniform float uBlur;
    uniform float uDim;
    uniform float uAspect;
    varying vec2 vUv;

    void main() {
      vec2 p = vUv * 2.0 - 1.0;
      p.x *= uAspect;
      float rc2 = 1.0 + uAspect * uAspect; // corner radius², keeps corners pinned
      float r2 = dot(p, p);
      vec2 q = p * (1.0 + uK * r2) / (1.0 + uK * rc2);
      float rim = smoothstep(0.42, 1.0, sqrt(r2 / rc2));
      q.x /= uAspect;
      vec2 suv = q * 0.5 + 0.5;

      // golden-angle spiral disc blur — taps spread across the whole
      // radius (not one ring), so the falloff is smooth instead of
      // stacking ghost copies of the image. The spiral is rotated by a
      // per-pixel noise angle (interleaved gradient noise) so the few
      // taps dither into fine grain rather than structured ghosting.
      float rad = uBlur * rim;
      float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      float rot = ign * 6.2831853;
      vec3 col = texture2D(tDiffuse, suv).rgb;
      float total = 1.0;
      for (int i = 0; i < ${BLUR_TAPS}; i++) {
        float fi = float(i);
        float r = sqrt((fi + 0.5) / ${BLUR_TAPS}.0);
        float ang = fi * 2.39996323 + rot;
        vec2 offs = vec2(cos(ang), sin(ang)) * r * rad;
        float w = 1.0 - r * 0.45; // gaussian-ish: center taps weigh more
        col += texture2D(tDiffuse, suv + offs).rgb * w;
        total += w;
      }
      col /= total;

      col *= 1.0 - uDim * rim;
      gl_FragColor = vec4(col, 1.0);
    }
  `,
});
postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMaterial));

// The lens magnifies the screen center by (1 + k·rc²); pointer math and
// drag speed both need the same mapping to stay accurate under the warp.
function lensZoom() {
  const a = lens.aspect.value;
  return 1 + lens.k.value * (1 + a * a);
}

// screen NDC → scene NDC as seen through the lens (mirror of the shader)
function distortPointer(x, y, out) {
  const a = lens.aspect.value;
  const px = x * a;
  const r2 = px * px + y * y;
  const f = (1 + lens.k.value * r2) / lensZoom();
  out.set((px * f) / a, y * f);
  return out;
}

function worldPerPixel() {
  const visibleW =
    2 * view.z * Math.tan(THREE.MathUtils.degToRad(FOV / 2)) * camera.aspect;
  return visibleW / window.innerWidth / lensZoom();
}

// ============================================================
// Thumbnail variant selection
// ============================================================
// Optimised AVIF/WebP variants live in /thumbs/opt/<slug>(@sm).{avif,webp}
// (generated by scripts/optimize-images.mjs). The gallery texture caps at
// 1024px, so the full tier is plenty; @sm is for small screens / slow links.
// We probe format support once, then build a URL per project — falling back
// to the original p.img if the optimised file 404s or the format is unknown.
//
// NB: probe *decode* support by actually loading a 1px sample — not
// canvas.toDataURL(), which tests *encode* support (Safari can display
// AVIF/WebP but can't encode them, so toDataURL gives a false negative).
const FORMAT_SAMPLES = {
  avif: 'data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADybWV0YQAAAAAAAAAoaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAGxpYmF2aWYAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABGgAAAB0AAAAoaWluZgAAAAAAAQAAABppbmZlAgAAAAABAABhdjAxQ29sb3IAAAAAamlwcnAAAABLaXBjbwAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgQAMAAAAABNjb2xybmNseAACAAIABoAAAAAXaXBtYQAAAAAAAAABAAEEAQKDBAAAACVtZGF0EgAKCBgABogQEDQgMgkQAAAAB8dSLfI=',
  webp: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
};
function probeFormat(fmt) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.width > 0 && img.height > 0);
    img.onerror = () => resolve(false);
    img.src = FORMAT_SAMPLES[fmt];
  });
}
// resolved before buildCards() runs; null → use the original jpg/png/webp
let IMG_FORMAT = null;
async function detectImageFormat() {
  if (await probeFormat('avif')) IMG_FORMAT = 'avif';
  else if (await probeFormat('webp')) IMG_FORMAT = 'webp';
}

function thumbURL(p) {
  if (!IMG_FORMAT) return p.img; // no modern format → original jpg/png/webp
  const tier = USE_SM ? '@sm' : '';
  return `/thumbs/opt/${p.slug}${tier}.${IMG_FORMAT}`;
}

// load an image, falling back to the original source if the optimised
// variant is missing for any reason
function loadThumb(p, onload) {
  const img = new Image();
  img.decoding = 'async';
  let triedFallback = false;
  img.onload = () => onload(img);
  img.onerror = () => {
    if (!triedFallback && img.src !== location.origin + p.img) {
      triedFallback = true;
      img.src = p.img;
    } else {
      onload(null);
    }
  };
  img.src = thumbURL(p);
  return img;
}

// ============================================================
// Card texture painting
// ============================================================
function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

// haze: { alpha, t } — blurred artwork drifting behind the card
function paintCard(ctx, p, img, blur, haze) {
  ctx.clearRect(0, 0, TEX_W, TEX_H);

  // card background + hairline border
  ctx.fillStyle = '#070707';
  ctx.fillRect(0, 0, TEX_W, TEX_H);

  if (blur && haze && haze.alpha > 0.003) {
    const t = haze.t;
    const scale = 1.3 + 0.09 * Math.sin(t * 0.55);
    const ox = Math.sin(t * 0.38) * 46;
    const oy = Math.cos(t * 0.29) * 34;
    const w = TEX_W * scale;
    const h = TEX_H * scale;
    ctx.globalAlpha = haze.alpha;
    ctx.drawImage(blur, (TEX_W - w) / 2 + ox, (TEX_H - h) / 2 + oy, w, h);
    // soft scrims so the type stays readable over the haze
    const grad = ctx.createLinearGradient(0, 0, 0, TEX_H);
    grad.addColorStop(0, `rgba(0,0,0,${0.38 * haze.alpha})`);
    grad.addColorStop(0.25, 'rgba(0,0,0,0)');
    grad.addColorStop(0.75, 'rgba(0,0,0,0)');
    grad.addColorStop(1, `rgba(0,0,0,${0.38 * haze.alpha})`);
    ctx.globalAlpha = 1;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, TEX_W, TEX_H);
  }

  const PAD = 44;

  // artwork — cover-fit into centered box
  const boxW = 730;
  const boxH = 502;
  const bx = (TEX_W - boxW) / 2;
  const by = (TEX_H - boxH) / 2 - 10;
  if (img) {
    const s = Math.max(boxW / img.width, boxH / img.height);
    const sw = boxW / s;
    const sh = boxH / s;
    ctx.save();
    ctx.beginPath();
    ctx.rect(bx, by, boxW, boxH);
    ctx.clip();
    ctx.drawImage(
      img,
      (img.width - sw) / 2,
      (img.height - sh) / 2,
      sw,
      sh,
      bx,
      by,
      boxW,
      boxH
    );
    ctx.restore();
  } else {
    ctx.fillStyle = '#111';
    ctx.fillRect(bx, by, boxW, boxH);
  }

  ctx.textBaseline = 'top';

  // title — top right (mono, small caps)
  ctx.fillStyle = '#d9d9d9';
  ctx.font = '24px "Space Mono", monospace';
  ctx.textAlign = 'right';
  let title = p.title;
  while (ctx.measureText(title).width > TEX_W * 0.4 && title.length > 8) {
    title = title.slice(0, -2);
  }
  if (title !== p.title) title += '…';
  const titleW = ctx.measureText(title).width;
  ctx.fillText(title, TEX_W - PAD, PAD + 6);

  // artist — top left. Collabs ("A ft. B & C") can run long, so step the
  // size down before truncating; it must never run into the title.
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  const clientMax = TEX_W - PAD * 2 - titleW - 36;
  let size = 40;
  ctx.font = `600 ${size}px "Space Grotesk", sans-serif`;
  while (ctx.measureText(p.client).width > clientMax && size > 28) {
    size -= 2;
    ctx.font = `600 ${size}px "Space Grotesk", sans-serif`;
  }
  let client = p.client;
  while (ctx.measureText(client).width > clientMax && client.length > 6) {
    client = client.slice(0, -2);
  }
  if (client !== p.client) client = client.trimEnd() + '…';
  ctx.fillText(client, PAD, PAD - 4 + (40 - size) / 2);

  // tag pills — bottom left
  ctx.font = '22px "Space Mono", monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  let tx = PAD;
  const ty = TEX_H - PAD - 26;
  const pillLimit = TEX_W - PAD - 110; // keep clear of the year
  for (const tag of p.tags) {
    const tw = ctx.measureText(tag).width;
    if (tx + tw + 40 > pillLimit) break;
    roundedRect(ctx, tx, ty - 26, tw + 40, 52, 26);
    ctx.fillStyle = 'rgba(20,20,20,0.92)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = '#e6e6e6';
    ctx.fillText(tag, tx + 20, ty + 2);
    tx += tw + 40 + 14;
  }

  // year — bottom right
  ctx.fillStyle = '#d9d9d9';
  ctx.font = '26px "Space Mono", monospace';
  ctx.textAlign = 'right';
  ctx.fillText(String(p.year), TEX_W - PAD, ty + 2);

  // grid hairline on right + bottom edges only — neighbours supply the
  // other two sides, so the seams read as one line, never doubled
  ctx.fillStyle = GRID_LINE_COLOR;
  ctx.fillRect(TEX_W - GRID_LINE, 0, GRID_LINE, TEX_H);
  ctx.fillRect(0, TEX_H - GRID_LINE, TEX_W, GRID_LINE);
}

// small, heavily blurred copy of the artwork for the hover haze.
// Not ctx.filter = 'blur()': Safari (desktop and iOS, through 26.x) ships the
// canvas filter attribute disabled by default and silently draws sharp.
// Resampling the art down to a few pixels and back up low-passes it the same
// way and renders identically in every browser.
function makeBlurCanvas(img) {
  const stage = (w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return [c, c.getContext('2d')];
  };

  // step the artwork down by halves first — a big single-hop downscale
  // aliases (bilinear skips pixels), and that noise would be magnified
  // straight back up into the haze
  let src = img;
  let w = img.width;
  let h = img.height;
  while (w / 2 >= 32) {
    w = Math.round(w / 2);
    h = Math.round(h / 2);
    const [c, x] = stage(w, h);
    x.drawImage(src, 0, 0, w, h);
    src = c;
  }

  // cover-fit into a tiny stage; this hard downscale is the blur
  const [tiny, tctx] = stage(16, 14);
  const s = Math.max(tiny.width / w, tiny.height / h);
  const sw = w * s;
  const sh = h * s;
  // overdraw past the edges so resampling has no transparent fringe
  tctx.drawImage(src, (tiny.width - sw) / 2 - 2, (tiny.height - sh) / 2 - 2, sw + 4, sh + 4);

  // upscale in two hops — one straight 8× bilinear jump leaves star-shaped
  // interpolation artifacts that the card-sized stretch would magnify
  const [mid, mctx] = stage(45, 40);
  mctx.drawImage(tiny, 0, 0, mid.width, mid.height);
  const [bc, bctx] = stage(128, 115);
  bctx.drawImage(mid, 0, 0, bc.width, bc.height);
  return bc;
}

// ============================================================
// Build the cards
// Tiles outnumber projects ~4×, so the grid is filled by dealing
// shuffled copies of the catalogue. Duplicates share one canvas
// texture per project, so memory doesn't grow with the tile count.
// ============================================================
const cards = []; // card objects, one per grid tile
const projectArt = []; // shared per-project { p, ctx, tex, img, blur }
let homeDeal = []; // projectArt index per tile, the unfiltered layout
const group = new THREE.Group();
scene.add(group);

const tileGeometry = new THREE.PlaneGeometry(TILE_W, TILE_H);

let texturesLoaded = 0;
const totalTextures = projects.length;
// Reveal as soon as the first screenful of tiles has art instead of
// blocking on all 34 downloads + paints + uploads; the rest keep
// streaming in and pop onto their (already-visible) placeholder cards.
const REVEAL_AT = Math.min(totalTextures, 14);
const loaderPct = document.getElementById('loaderPct');
const loaderBar = document.getElementById('loaderBar');

function bumpLoader() {
  texturesLoaded++;
  const pct = Math.round(Math.min(texturesLoaded / REVEAL_AT, 1) * 100);
  loaderPct.textContent = pct + '%';
  loaderBar.style.width = pct + '%';
  if (texturesLoaded === REVEAL_AT || texturesLoaded === totalTextures) onReady();
}

function makeCardTexture(cv) {
  const tex = new THREE.CanvasTexture(cv);
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  // anisotropic sampling keeps the thin grid hairlines from shimmering as
  // the grid pans; 8× is plenty and cheap on modern mobile GPUs
  tex.anisotropy = LOW_END ? Math.min(8, maxAniso) : maxAniso;
  return tex;
}

// A card-sized 2D canvas. On mobile the backing bitmap is physically
// smaller (TEX_SCALE), but everything is still drawn in the 1024×920
// design space via the one-off context scale, so paintCard() and its
// callers stay resolution-agnostic.
function makeCardCanvas() {
  const cv = document.createElement('canvas');
  cv.width = Math.round(TEX_W * TEX_SCALE);
  cv.height = Math.round(TEX_H * TEX_SCALE);
  const ctx = cv.getContext('2d');
  ctx.scale(TEX_SCALE, TEX_SCALE);
  return { cv, ctx };
}

// MeshBasicMaterial with a saturation uniform so filtered-out cards
// can desaturate to black & white without a separate texture
function makeCardMaterial(tex, uSat) {
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSat = uSat;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uSat;')
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
  float cardGray = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  diffuseColor.rgb = mix(vec3(cardGray), diffuseColor.rgb, uSat);`
      );
  };
  mat.customProgramCacheKey = () => 'ughd-card';
  return mat;
}

function dealProjects(count, pool) {
  const indices = pool ?? projectArt.map((_, i) => i);
  const deal = [];
  while (deal.length < count) {
    const copy = [...indices];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    deal.push(...copy);
  }
  return deal.slice(0, count);
}

function setCardArt(card, art) {
  card.art = art;
  card.project = art.p;
  card.material.map = art.tex;
}

// One CanvasTexture per project (shared by every tile showing it), painted
// once and then streamed the real artwork. Independent of the tile grid, so
// it survives grid rebuilds.
function buildTextures() {
  for (const p of projects) {
    const { cv, ctx } = makeCardCanvas();
    paintCard(ctx, p, null, null, null);
    projectArt.push({ p, ctx, tex: makeCardTexture(cv), img: null, blur: null });
  }

  // one artwork load per project — every duplicate updates for free.
  // The loader still covers a full load on capable+fast clients (unchanged
  // reveal); loadThumb just streams smaller, format-optimised bytes.
  for (const art of projectArt) {
    loadThumb(art.p, (img) => {
      if (img) {
        art.img = img;
        art.blur = makeBlurCanvas(img);
        paintCard(art.ctx, art.p, img, null, null);
        art.tex.needsUpdate = true;
      }
      bumpLoader();
    });
  }
}

// (Re)build the tile meshes for the current COLS×ROWS. Called once at start
// and again whenever the viewport-fitted grid size changes (orientation).
// The per-project textures are reused; only the lightweight meshes/materials
// are recreated. Any current filter is re-applied by the caller.
function buildTiles() {
  for (const c of cards) {
    gsap.killTweensOf(c.material);
    gsap.killTweensOf(c.material.color);
    gsap.killTweensOf(c.uSat);
    if (c.hoverUnit) releaseHover(c.hoverUnit);
    group.remove(c.mesh);
    c.material.dispose();
  }
  cards.length = 0;
  hovered = null;

  homeDeal = dealProjects(COLS * ROWS);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const i = r * COLS + c;
      const uSat = { value: 1 };
      const mat = makeCardMaterial(projectArt[homeDeal[i]].tex, uSat);

      const mesh = new THREE.Mesh(tileGeometry, mat);
      group.add(mesh);

      const card = {
        mesh,
        material: mat,
        project: null,
        art: null,
        uSat,
        haze: { alpha: 0, t: 0 },
        hoverUnit: null,
        baseX: c * STEP_X,
        baseY: r * STEP_Y,
        filtered: false,
      };
      setCardArt(card, projectArt[homeDeal[i]]);
      mesh.userData.card = card;
      cards.push(card);
    }
  }
}

// ============================================================
// Grid scroll state (lenis-style lerp toward target). The grid
// wraps modulo its world size, so scrolling is endless both ways.
// ============================================================
const off = { x: 0, y: 0 };
const target = { x: 0, y: 0 };
const para = { x: 0, y: 0 }; // smoothed mouse parallax

function wrapCoord(v, span) {
  return ((v % span) + span * 1.5) % span - span / 2;
}

// tiles wrap around whatever the camera is looking at, so the grid
// stays seamless even while the view flies into a card
function layoutTiles() {
  const cx = view.x + para.x;
  const cy = view.y + para.y;
  for (const c of cards) {
    c.mesh.position.x = cx + wrapCoord(c.baseX + off.x - cx, WRAP_W);
    c.mesh.position.y = cy + wrapCoord(c.baseY + off.y - cy, WRAP_H);
  }
}

// ============================================================
// Pointer interaction
// ============================================================
const pointer = new THREE.Vector2(10, 10);
const lensPointer = new THREE.Vector2();
const raycaster = new THREE.Raycaster();
let dragging = false;
let downAt = { x: 0, y: 0, t: 0 };
let last = { x: 0, y: 0, t: 0 };
let vel = { x: 0, y: 0 };
let hovered = null; // card object
let detailOpen = false;
let introDone = false;

// ---- render-on-demand gate ----
// The two render passes are skipped whenever nothing is moving. Interactions
// and animations bump `wakeUntil`; the animate loop also keeps rendering while
// drag/inertia/parallax is still settling or a tween/hover is live. On desktop
// the idle drift keeps it settling forever, so that path renders every frame
// exactly as before — the idling only kicks in on touch (drift is off there).
const RENDER_EPS = 1e-4;
const IDLE_FRAME_MS = 1000 / 30; // slow idle drift is throttled to ~30fps on phones
let wakeUntil = 0;
let renderedLastFrame = true;
let lastRenderMs = 0;
const wake = (ms = 700) => {
  wakeUntil = Math.max(wakeUntil, performance.now() + ms);
};

canvas.addEventListener('pointerdown', (e) => {
  if (detailOpen || !introDone || isPageOpen()) return;
  dragging = true;
  canvas.classList.add('is-dragging');
  canvas.setPointerCapture(e.pointerId);
  downAt = { x: e.clientX, y: e.clientY, t: performance.now() };
  last = { ...downAt };
  vel = { x: 0, y: 0 };
});

canvas.addEventListener('pointermove', (e) => {
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
  wake(); // pointer moved → parallax (and hover) need a few frames to catch up

  if (!dragging) return;
  const now = performance.now();
  const dx = e.clientX - last.x;
  const dy = e.clientY - last.y;
  const dt = Math.max(now - last.t, 1);
  const wpp = worldPerPixel();

  // grab-the-wall: content follows the pointer on both axes
  target.x += dx * wpp;
  target.y -= dy * wpp;

  vel.x = (dx * wpp) / dt;
  vel.y = (dy * wpp) / dt;
  last = { x: e.clientX, y: e.clientY, t: now };
});

canvas.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  dragging = false;
  wake(1500); // keep full frame-rate through the inertia fling
  canvas.classList.remove('is-dragging');

  const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
  const elapsed = performance.now() - downAt.t;

  if (moved < 6 && elapsed < 400) {
    handleTap(e);
    return;
  }

  // inertia throw
  const sinceMove = performance.now() - last.t;
  if (sinceMove < 60) {
    target.x += vel.x * 16 * THROW;
    target.y -= vel.y * 16 * THROW;
  }
});

window.addEventListener(
  'wheel',
  (e) => {
    if (detailOpen || !introDone || isPageOpen() || listMode) return;
    const wpp = worldPerPixel();
    target.x -= e.deltaX * wpp;
    target.y += e.deltaY * wpp;
    wake();
  },
  { passive: true }
);

// ============================================================
// Hover + tap
// ============================================================
function raycastCard() {
  distortPointer(pointer.x, pointer.y, lensPointer);
  raycaster.setFromCamera(lensPointer, camera);
  const hits = raycaster.intersectObjects(group.children, false);
  return hits.length ? hits[0].object.userData.card : null;
}

// Duplicates share textures, so the animated hover haze is painted
// into one of two dedicated canvases swapped onto the hovered card
// (two, so a fade-out can finish while the next hover fades in).
function makeHoverUnit() {
  const { cv, ctx } = makeCardCanvas();
  return { ctx, tex: makeCardTexture(cv), card: null };
}
// touch devices have no hover, so the loop never paints these — skip
// allocating the two extra card-sized canvases/textures there
const hoverUnits = COARSE_POINTER ? [] : [makeHoverUnit(), makeHoverUnit()];

function releaseHover(unit) {
  if (!unit.card) return;
  const c = unit.card;
  gsap.killTweensOf(c.haze);
  c.haze.alpha = 0;
  c.material.map = c.art.tex; // back to the shared texture
  c.hoverUnit = null;
  unit.card = null;
}

function acquireHover(card) {
  let unit = hoverUnits.find((u) => !u.card);
  if (!unit) unit = hoverUnits.find((u) => u.card !== card) || hoverUnits[0];
  releaseHover(unit);
  unit.card = card;
  card.hoverUnit = unit;
  paintCard(unit.ctx, card.project, card.art.img, card.art.blur, card.haze);
  unit.tex.needsUpdate = true;
  card.material.map = unit.tex;
}

function setHover(card) {
  if (hovered === card) return;
  wake();
  if (hovered) {
    const off = hovered;
    const unit = off.hoverUnit;
    gsap.to(off.material.color, { r: 1, g: 1, b: 1, duration: 0.35 });
    if (unit) {
      gsap.to(off.haze, {
        alpha: 0,
        duration: 0.45,
        ease: 'power2.out',
        onComplete: () => releaseHover(unit),
      });
    }
  }
  hovered = card;
  if (hovered) {
    gsap.to(hovered.material.color, { r: 1.18, g: 1.18, b: 1.18, duration: 0.25 });
    if (hovered.art.blur) {
      acquireHover(hovered);
      gsap.to(hovered.haze, { alpha: 1, duration: 0.5, ease: 'power2.out' });
    }
    playTick();
  }
  canvas.style.cursor = hovered ? 'pointer' : dragging ? 'grabbing' : 'grab';
}

function handleTap(e) {
  // Touch has no hover, so `pointer` (written only on pointermove) can be stale
  // from the previous tap — a clean tap fires pointerdown→pointerup with no
  // move. Hit-test the actual release point instead.
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
  const card = raycastCard();
  if (card && !card.filtered) openDetail(card);
}

// ============================================================
// Detail overlay
// ============================================================
const detailEl = document.getElementById('detail');
const detailBack = document.getElementById('detailBack');

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function openDetail(card) {
  openProject(card.project, card.mesh.position);
}

// `tile` is the grid tile to fly the camera into; null when opened from the
// list view, where the gallery is hidden and the overlay just slides up.
let detailFlew = false;
function openProject(p, tile) {
  if (detailOpen) return;
  detailOpen = true;
  wake(1200); // camera flies in + lens flattens over ~0.9s

  document.getElementById('detailClient').textContent = p.client;
  document.getElementById('detailTitle').textContent = p.title;
  document.getElementById('detailYear').textContent = p.year;
  document.getElementById('detailTags').innerHTML = p.tags
    .map((t) => `<span>${esc(t)}</span>`)
    .join('');
  document.getElementById('detailDesc').textContent = describe(p);
  document.getElementById('detailArtist').textContent = p.client;

  // record label logo under the video, only for releases with a known label
  const labelEl = document.getElementById('detailLabel');
  const label = p.label && labels[p.label];
  if (label) {
    labelEl.src = label.logo;
    labelEl.alt = label.name;
    labelEl.title = label.name;
    labelEl.hidden = false;
  } else {
    labelEl.hidden = true;
    labelEl.removeAttribute('src');
    labelEl.alt = '';
  }

  const media = document.getElementById('detailMedia');
  if (p.youtube && p.ageRestricted) {
    // YouTube refuses to play age-restricted videos in an embed, so show the
    // artwork with a link out instead of a dead player
    media.innerHTML = `<picture>
      <source srcset="/thumbs/opt/${p.slug}.avif" type="image/avif" />
      <source srcset="/thumbs/opt/${p.slug}.webp" type="image/webp" />
      <img src="${p.img}" alt="${esc(p.title)}" />
    </picture>
    <a class="detail__watch" href="https://www.youtube.com/watch?v=${p.youtube}" target="_blank" rel="noopener">
      Watch on YouTube<small>Age-restricted by YouTube, so it can't play here</small>
    </a>`;
  } else if (p.vimeo) {
    // title/byline/portrait off strips the player chrome so the embed sits
    // closer to the rest of the site; dnt=1 keeps Vimeo from setting
    // tracking cookies
    media.innerHTML = `<iframe src="https://player.vimeo.com/video/${p.vimeo}?autoplay=1&title=0&byline=0&portrait=0&dnt=1" title="${p.title}" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowfullscreen></iframe>`;
  } else if (p.youtube) {
    media.innerHTML = `<iframe src="https://www.youtube.com/embed/${p.youtube}?autoplay=1&rel=0" title="${p.title}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
  } else {
    // <picture> lets the browser pick AVIF/WebP and fall back to the
    // original automatically; full tier for this large hero view
    media.innerHTML = `<picture>
      <source srcset="/thumbs/opt/${p.slug}.avif" type="image/avif" />
      <source srcset="/thumbs/opt/${p.slug}.webp" type="image/webp" />
      <img src="${p.img}" alt="${p.title}" />
    </picture>`;
  }

  detailEl.setAttribute('aria-hidden', 'false');
  detailEl.style.visibility = 'visible';

  // a video is about to autoplay — get the music out of the way fast
  if ((p.vimeo || p.youtube) && !p.ageRestricted) duckMusic();

  // fly the camera into the tile while the lens flattens out,
  // then slide the page in
  const tl = gsap.timeline();
  if (tile) {
    tl.to(view, { x: tile.x, y: tile.y, z: zoomZ(), duration: 0.85, ease: 'power3.inOut' }, 0)
      .to(lens.k, { value: 0, duration: 0.85, ease: 'power3.inOut' }, 0)
      .to(lens.blur, { value: 0, duration: 0.85, ease: 'power2.out' }, 0);
  }
  tl.to(detailEl, { y: 0, duration: 0.9, ease: 'power4.inOut' }, tile ? 0.18 : 0).from(
    detailEl.querySelectorAll('.detail__bar, .detail__title, .detail__meta, .detail__media, .detail__credit, .detail__desc'),
    { y: 48, opacity: 0, duration: 0.7, stagger: 0.06, ease: 'power3.out' },
    tile ? 0.55 : 0.37
  );
  detailFlew = !!tile;
}

function closeDetail() {
  if (!detailOpen) return;
  wake(1200); // camera flies back out + lens re-forms
  unduckMusic();
  const tl = gsap.timeline({
    onComplete: () => {
      detailOpen = false;
      detailEl.style.visibility = 'hidden';
      detailEl.setAttribute('aria-hidden', 'true');
      document.getElementById('detailMedia').innerHTML = '';
    },
  });
  tl.to(detailEl, { y: '100%', duration: 0.8, ease: 'power4.inOut' }, 0);
  if (detailFlew) {
    tl.to(view, { x: 0, y: 0, z: restZ(), duration: 0.9, ease: 'power3.inOut' }, 0.1)
      .to(lens.k, { value: LENS_K, duration: 0.9, ease: 'power3.inOut' }, 0.1)
      .to(lens.blur, { value: LENS_BLUR, duration: 0.9, ease: 'power2.in' }, 0.1);
  }
}

detailBack.addEventListener('click', closeDetail);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDetail();
});

// set initial transform via gsap so .to(y:0) works
gsap.set(detailEl, { y: '100%' });

// ============================================================
// Filter — nothing moves. The grid ripple-fades in place: matched
// projects reappear on the tiles nearest the current view, full
// colour; every other tile refills with the rest, greyed out.
// ============================================================
const filterBtn = document.getElementById('filterBtn');
const filterPanel = document.getElementById('filterPanel');
let activeFilter = 'ALL';
let activeParentTag = null; // remembered so a grid rebuild can re-apply it

filterTags.forEach((item) => {
  if (item.sub) {
    const group = document.createElement('div');
    group.className = 'filter-group';

    const btn = document.createElement('button');
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      const subPanel = group.querySelector('.filter-subpanel');
      const wasOpen = subPanel.classList.contains('is-open');
      filterPanel.querySelectorAll('.filter-subpanel').forEach((p) => p.classList.remove('is-open'));
      applyFilter(item.label, btn);
      if (!wasOpen) subPanel.classList.add('is-open');
    });
    group.appendChild(btn);

    const subPanel = document.createElement('div');
    subPanel.className = 'filter-subpanel';
    item.sub.forEach((subTag) => {
      const sb = document.createElement('button');
      sb.textContent = subTag;
      sb.classList.add('filter-sub');
      sb.addEventListener('click', (e) => {
        e.stopPropagation();
        filterPanel.querySelectorAll('button').forEach((b) => {
          b.classList.remove('is-active');
          b.classList.remove('is-parent-active');
        });
        btn.classList.add('is-parent-active');
        sb.classList.add('is-active');
        applyFilter(subTag, sb, item.label);
      });
      subPanel.appendChild(sb);
    });
    group.appendChild(subPanel);
    filterPanel.appendChild(group);
  } else {
    const btn = document.createElement('button');
    btn.textContent = item.label;
    if (item.label === 'ALL') btn.classList.add('is-active');
    btn.addEventListener('click', () => {
      filterPanel.querySelectorAll('.filter-subpanel').forEach((p) => p.classList.remove('is-open'));
      applyFilter(item.label, btn);
    });
    filterPanel.appendChild(btn);
  }
});

filterBtn.addEventListener('click', () => {
  const isOpening = !filterPanel.classList.contains('is-open');
  filterPanel.classList.toggle('is-open');
  if (isOpening) {
    let i = 0;
    for (const child of filterPanel.children) {
      const btn = child.tagName === 'BUTTON' ? child : child.querySelector(':scope > button');
      if (btn) {
        btn.style.setProperty('--reveal-delay', `${50 + i * 45}ms`);
        i++;
      }
    }
  }
});

function applyFilter(tag, btn, parentTag = null) {
  activeFilter = tag;
  activeParentTag = parentTag;
  wake(1600); // ripple: staggered opacity/desaturation tweens across the grid
  setHover(null);

  if (!parentTag) {
    filterPanel.querySelectorAll('button').forEach((b) => {
      b.classList.remove('is-active');
      b.classList.remove('is-parent-active');
    });
    btn.classList.add('is-active');
  }

  const on = tag !== 'ALL';
  filterBtn.classList.toggle('has-filter', on);
  filterBtn.setAttribute('aria-label', on ? `Filter (showing ${parentTag ? parentTag + ' › ' : ''}${tag})` : 'Filter');

  reassignGrid(tag, parentTag, true);
  if (listMode) renderList();
}

// a filter can stand for several tags (`match` in filterTags), e.g.
// ANIMATION & MOTION covers both 2D ANIMATION and MOTION
const filterMatch = Object.fromEntries(filterTags.filter((f) => f.match).map((f) => [f.label, f.match]));

function matchesFilter(p, tag, parentTag) {
  if (tag === 'ALL') return true;
  if (parentTag) return p.tags.includes(parentTag) && p.tags.some((t) => t.includes(tag));
  const wanted = filterMatch[tag] || [tag];
  return p.tags.some((t) => wanted.some((w) => t.includes(w)));
}

// ============================================================
// List view — the same projects as a plain scrolling index. The
// gallery's render loop pauses while it's up (see animate()).
// ============================================================
const workList = document.getElementById('workList');
const workListRows = document.getElementById('workListRows');
const viewBtns = document.querySelectorAll('.viewtoggle__btn');
let listMode = false;

// newest first reads best as an index; ties keep data order
const listOrder = projects
  .map((p, i) => ({ p, i }))
  .sort((a, b) => b.p.year - a.p.year || a.i - b.i)
  .map((x) => x.p);

function renderList() {
  const shown = listOrder.filter((p) => matchesFilter(p, activeFilter, activeParentTag));
  workListRows.innerHTML = shown
    .map(
      (p) => `<li>
      <div class="worklist__row" role="button" tabindex="0" data-slug="${esc(p.slug)}" aria-label="${esc(p.client)}, ${esc(p.title)}">
        <span class="worklist__thumb"><picture>
          <source srcset="/thumbs/opt/${esc(p.slug)}@sm.avif" type="image/avif" />
          <source srcset="/thumbs/opt/${esc(p.slug)}@sm.webp" type="image/webp" />
          <img src="${esc(p.img)}" alt="" loading="lazy" decoding="async" />
        </picture></span>
        <span class="worklist__artist">${esc(p.client)}</span>
        <span class="worklist__title">${esc(p.title)}</span>
        <span class="worklist__tags">${p.tags.map(tagChip).join('')}</span>
        <span class="worklist__year">${p.year}</span>
      </div>
    </li>`
    )
    .join('');

  // "Filtered by" bar at the top of the list
  const on = activeFilter !== 'ALL';
  workListActive.hidden = !on;
  if (on) {
    workListChip.textContent = activeParentTag ? `${activeParentTag} › ${activeFilter}` : activeFilter;
    workListCount.textContent = `${shown.length} ${shown.length === 1 ? 'project' : 'projects'}`;
  }
}

// Which filter a card tag maps to: LYRIC VIDEO genres are sub-filters,
// MOTION / 2D ANIMATION fold into ANIMATION & MOTION. Tags with no
// filter (SOCIAL, ILLUSTRATION) come back null and render as plain text.
const lyricGroup = filterTags.find((f) => f.sub);
function filterForTag(t) {
  if (filterTags.some((f) => f.label === t && !f.match)) return { tag: t, parent: null };
  if (lyricGroup && lyricGroup.sub.includes(t)) return { tag: t, parent: lyricGroup.label };
  const merged = filterTags.find((f) => f.match && f.match.some((w) => t.includes(w)));
  return merged ? { tag: merged.label, parent: null } : null;
}
function tagChip(t) {
  const f = filterForTag(t);
  if (!f) return `<i>${esc(t)}</i>`;
  const active = f.tag === activeFilter && f.parent === activeParentTag;
  return `<button type="button" class="worklist__tag${active ? ' is-active' : ''}" data-tag="${esc(f.tag)}"${
    f.parent ? ` data-parent="${esc(f.parent)}"` : ''
  } title="Show all ${esc(f.parent ? f.parent + ' › ' + f.tag : f.tag)}">${esc(t)}</button>`;
}

// Select a filter from code (list tags, "Show all"), keeping the filter
// panel's button states in step with a real click.
function selectFilter(tag, parent = null) {
  const top = [...filterPanel.querySelectorAll(':scope > button, :scope > .filter-group > button')];
  filterPanel.querySelectorAll('.filter-subpanel').forEach((p) => p.classList.remove('is-open'));
  if (parent) {
    const parentBtn = top.find((b) => b.textContent === parent);
    const group = parentBtn?.closest('.filter-group');
    const sb = group && [...group.querySelectorAll('.filter-sub')].find((b) => b.textContent === tag);
    if (!sb) return;
    filterPanel.querySelectorAll('button').forEach((b) => b.classList.remove('is-active', 'is-parent-active'));
    parentBtn.classList.add('is-parent-active');
    sb.classList.add('is-active');
    group.querySelector('.filter-subpanel').classList.add('is-open');
    applyFilter(tag, sb, parent);
  } else {
    const btn = top.find((b) => b.textContent === tag);
    if (btn) applyFilter(tag, btn);
  }
}

workListRows.addEventListener('click', (e) => {
  const tagBtn = e.target.closest('.worklist__tag');
  if (tagBtn) {
    selectFilter(tagBtn.dataset.tag, tagBtn.dataset.parent || null);
    workList.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  const row = e.target.closest('.worklist__row');
  if (!row) return;
  const p = projects.find((x) => x.slug === row.dataset.slug);
  if (p) openProject(p, null);
});
workListRows.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('worklist__row')) {
    e.preventDefault();
    e.target.click();
  }
});

const workListActive = document.getElementById('workListActive');
const workListChip = document.getElementById('workListChip');
const workListCount = document.getElementById('workListCount');
// the chip opens the filter menu so the choice can be changed from there
workListChip.addEventListener('click', () => {
  if (!filterPanel.classList.contains('is-open')) filterBtn.click();
});
document.getElementById('workListClear').addEventListener('click', () => selectFilter('ALL'));

function setView(mode) {
  const toList = mode === 'list';
  if (toList === listMode) return;
  listMode = toList;
  viewBtns.forEach((b) => {
    const on = b.dataset.view === mode;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.body.classList.toggle('is-list', toList);
  if (toList) {
    renderList();
    setHover(null);
    workList.hidden = false;
    workList.scrollTop = 0;
    gsap.fromTo(workList, { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.45, ease: 'power3.out' });
  } else {
    gsap.to(workList, {
      opacity: 0,
      duration: 0.25,
      ease: 'power2.in',
      onComplete: () => {
        workList.hidden = true;
      },
    });
    wake(800); // the paused gallery needs a few frames to come back
  }
}

viewBtns.forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

// the toggle is hidden on phones (styles.css @900px), so never strand a
// visitor in list view after a resize or rotation
const phoneMQ = window.matchMedia('(max-width: 900px)');
phoneMQ.addEventListener?.('change', (e) => {
  if (e.matches) setView('grid');
});

// Assign a project to every tile for the given filter: matched projects (one
// each) take the tiles nearest the view centre, the rest refill greyed-out.
// `animated` ripples the change in place; when false (a grid rebuild) it
// snaps instantly so the freshly-built tiles land in the right state.
function reassignGrid(tag, parentTag, animated) {
  const isAll = tag === 'ALL';
  const matchIdx = [];
  const restIdx = [];
  projectArt.forEach((a, i) => {
    let match;
    if (isAll) {
      match = true;
    } else {
      match = matchesFilter(a.p, tag, parentTag);
    }
    if (match) matchIdx.push(i);
    else restIdx.push(i);
  });

  // rank tiles by how close they sit to the view center right now
  const ranked = cards
    .map((c) => ({
      c,
      d: Math.hypot(c.mesh.position.x - view.x, c.mesh.position.y - view.y),
    }))
    .sort((a, b) => a.d - b.d);

  const fillDeal = isAll
    ? null
    : dealProjects(Math.max(cards.length - matchIdx.length, 0), restIdx.length ? restIdx : matchIdx);

  ranked.forEach(({ c, d }, k) => {
    const cardIndex = cards.indexOf(c);
    let artIdx;
    let isMatch;
    if (isAll) {
      artIdx = homeDeal[cardIndex];
      isMatch = true;
    } else if (k < matchIdx.length) {
      artIdx = matchIdx[k];
      isMatch = true;
    } else {
      artIdx = fillDeal[k - matchIdx.length];
      isMatch = false;
    }
    const art = projectArt[artIdx];

    gsap.killTweensOf(c.material);
    if (c.hoverUnit) releaseHover(c.hoverUnit);
    gsap.killTweensOf(c.material.color);
    c.material.color.setRGB(1, 1, 1);

    if (!animated) {
      setCardArt(c, art);
      c.filtered = !isMatch;
      gsap.killTweensOf(c.uSat);
      c.uSat.value = isMatch ? 1 : 0;
      c.material.opacity = isMatch ? 1 : 0.4;
      return;
    }

    const delay = Math.min(d * 0.024, 0.55);
    gsap
      .timeline()
      .to(c.material, { opacity: 0, duration: 0.24, delay, ease: 'power2.in' })
      .add(() => {
        setCardArt(c, art);
        c.filtered = !isMatch;
        gsap.killTweensOf(c.uSat);
        c.uSat.value = isMatch ? 1 : 0;
      })
      .to(c.material, {
        opacity: isMatch ? 1 : 0.4,
        duration: 0.5,
        ease: 'power2.out',
      });
  });
}

// ============================================================
// Sound + chrome — shared engine in audio.js, lead form modal,
// and the page-card overlay (About slides up over the gallery)
// ============================================================
initAudio();
initLeadForm();
initPages();
initNavPill();

// ============================================================
// Clocks
// ============================================================
function tickClocks() {
  const fmt = (tz) =>
    new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: tz,
    }).format(new Date());
  document.getElementById('clock-us').textContent = fmt('America/New_York');
  document.getElementById('clock-lk').textContent = fmt('Asia/Colombo');
}
tickClocks();
setInterval(tickClocks, 30_000);

// ============================================================
// Intro / loader
// ============================================================
let readyFired = false;
function onReady() {
  if (readyFired) return;
  readyFired = true;

  const loader = document.getElementById('loader');

  // reduced-motion: just fade the loader and settle — no fly-in or pan
  if (REDUCED_MOTION) {
    gsap.to(loader, {
      opacity: 0,
      duration: 0.4,
      onComplete: () => {
        loader.style.display = 'none';
        introDone = true;
      },
    });
    return;
  }

  const tl = gsap.timeline();
  tl.to(loader, { opacity: 0, duration: 0.6, ease: 'power2.out', delay: 0.2 })
    .set(loader, { display: 'none' })
    .fromTo(
      view,
      { z: restZ() * 2.1 },
      { z: restZ(), duration: 1.8, ease: 'power3.inOut' },
      0.2
    )
    .fromTo(
      lens.k,
      { value: LENS_K * 2.4 },
      { value: LENS_K, duration: 1.8, ease: 'power3.inOut' },
      0.2
    )
    .add(() => {
      introDone = true;
    }, 1.2);

  // gentle establishing pan
  gsap.fromTo(
    target,
    { x: -STEP_X * 1.4 },
    { x: 0, duration: 2.2, ease: 'power3.out', delay: 0.2 }
  );
}

// fallback if some image hangs
setTimeout(() => onReady(), 8000);

// ============================================================
// Render loop
// ============================================================
// while a headset session owns the loop (renderer.setAnimationLoop), the
// desktop rAF chain pauses; it resumes when VR exits.
let vrActive = false;

function animate() {
  if (vrActive) return;
  requestAnimationFrame(animate);
  // list view covers the gallery completely, so skip all work until it closes
  if (listMode) return;

  // remember pre-update positions so we can tell how much the grid actually
  // moved this frame (drives the render / idle-throttle decision below)
  const preOffX = off.x;
  const preOffY = off.y;
  const preParaX = para.x;
  const preParaY = para.y;

  off.x += (target.x - off.x) * LERP;
  off.y += (target.y - off.y) * LERP;

  // parallax: ease toward the cursor-driven offset (away from cursor)
  // parallax is a fine-pointer affordance (grid drifts toward the cursor);
  // touch has no hovering cursor, so disable it there — which also stops the
  // grid being nudged toward the off-screen initial pointer before first touch
  const paraTargetX = detailOpen || COARSE_POINTER ? 0 : pointer.x * PARA_X;
  const paraTargetY = detailOpen || COARSE_POINTER ? 0 : -pointer.y * PARA_Y;
  para.x += (paraTargetX - para.x) * PARA_LERP;
  para.y += (paraTargetY - para.y) * PARA_LERP;

  camera.position.set(view.x + para.x, view.y + para.y, view.z);
  layoutTiles();

  // repaint any active hover haze (at most two per frame)
  const now = performance.now() / 1000;
  for (const u of hoverUnits) {
    if (!u.card) continue;
    const c = u.card;
    c.haze.t = now;
    paintCard(u.ctx, c.project, c.art.img, c.art.blur, c.haze);
    u.tex.needsUpdate = true;
  }

  if (!dragging && !detailOpen && introDone && !isPageOpen()) {
    // slow idle drift — the cinematic wandering pan, on every device now
    // (stilled only for reduced-motion users); on phones the render below
    // is throttled to ~30fps so it stays gentle on the GPU/battery
    if (!REDUCED_MOTION) target.x -= 0.0012;
    // hover is a fine-pointer affordance — skip the per-frame raycast +
    // haze repaint on touch devices, where there's no real hover anyway
    if (!COARSE_POINTER) {
      const card = raycastCard();
      setHover(card && !card.filtered ? card : null);
    }
  } else if (dragging || isPageOpen()) {
    setHover(null);
  }

  // Render-on-demand. `interacting` = a gesture / fast inertia / live tween /
  // hover; `moved` = how far the grid actually shifted this frame. Draw every
  // frame while interacting; when the only motion is the slow idle drift,
  // throttle to ~30fps on phones (imperceptible for so gentle a pan, but half
  // the GPU); when nothing moves, draw one last frame then let the GPU idle.
  const nowMs = performance.now();
  const interacting =
    dragging ||
    nowMs < wakeUntil ||
    !introDone ||
    gsap.isTweening(view) ||
    gsap.isTweening(lens.k) ||
    gsap.isTweening(lens.blur) ||
    hoverUnits.some((u) => u.card);
  const moved =
    Math.abs(off.x - preOffX) +
    Math.abs(off.y - preOffY) +
    Math.abs(para.x - preParaX) +
    Math.abs(para.y - preParaY);
  const changing = interacting || moved > RENDER_EPS;

  let doRender;
  if (!changing) doRender = renderedLastFrame; // one trailing frame, then idle
  else if (COARSE_POINTER && !interacting) doRender = nowMs - lastRenderMs >= IDLE_FRAME_MS;
  else doRender = true;

  if (doRender) {
    renderer.setRenderTarget(sceneRT);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(postScene, postCamera);
    lastRenderMs = nowMs;
  }
  renderedLastFrame = changing;
}

let gridResizeTimer = null;
window.addEventListener('resize', () => {
  wake();
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  lens.aspect.value = camera.aspect;
  renderer.setSize(window.innerWidth, window.innerHeight);
  sceneRT.dispose();
  sceneRT = makeRenderTarget();
  postMaterial.uniforms.tDiffuse.value = sceneRT.texture;
  // re-fit the rest distance unless a tween owns view.z right now
  if (!detailOpen && introDone && !gsap.isTweening(view)) {
    view.z = restZ();
  }
  // Re-fit the grid to the new viewport (debounced so orientation changes and
  // the mobile URL-bar show/hide don't thrash). Only rebuild when the fitted
  // dimensions actually change; the shared textures are reused, and any live
  // filter is re-applied so the state carries across the rebuild.
  clearTimeout(gridResizeTimer);
  gridResizeTimer = setTimeout(() => {
    // textures not yet built (fonts/format detection still pending) — nothing to rebuild
    if (projectArt.length === 0) return;
    // don't tear down the tile grid while the detail overlay is open; the
    // camera is zoomed to a specific tile position and buildTiles() disposes
    // every mesh, leaving the scene inconsistent until closeDetail runs
    if (detailOpen) return;
    const prevCols = COLS;
    const prevRows = ROWS;
    applyGridSize();
    if (COLS !== prevCols || ROWS !== prevRows) {
      buildTiles();
      if (activeFilter !== 'ALL') reassignGrid(activeFilter, activeParentTag, false);
      wake();
    }
  }, 250);
});

// wait for fonts so canvas labels render with the right typefaces, and
// resolve AVIF/WebP support before requesting any thumbnails
Promise.all([document.fonts.ready, detectImageFormat()]).then(() => {
  buildTextures();
  buildTiles();
  animate();

  // Progressive enhancement: a Quest browser gets an "Enter VR" button.
  // Entering hides the flat grid + post pass and hands the loop to XR.
  // Only fetch the WebXR module graph where it could actually run.
  if (navigator.xr && window.isSecureContext) {
    import('./vr/index.js').then(({ initVR }) => {
      initVR({
        renderer,
        scene,
        camera,
        projectArt,
        tileGeometry,
        makeCardMaterial,
        onEnter: () => {
          vrActive = true;
          group.visible = false; // hide the flat wrapping grid
        },
        onExit: () => {
          vrActive = false;
          group.visible = true;
          animate(); // resume the desktop loop + fisheye post pass
        },
      });
    });
  }
});
