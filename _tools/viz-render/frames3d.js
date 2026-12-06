/* UPVC Club — photoreal window / door renderer (Three.js).
   Builds each product as real 3D geometry (mitred, bevelled profiles, glazing
   beads, gaskets, glass, hardware) with physically based materials, lights it
   with an image-based studio environment plus a soft key light with shadows,
   and renders a straight-on orthographic view into a transparent canvas.
   The camera visualizer then warps that canvas onto the user's wall.
   Exposes window.UPVC3D.render(typeId, { finish, glass, width, height }) -> canvas. */
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { WebGLPathTracer, GradientEquirectTexture, DenoiseMaterial } from "three-gpu-pathtracer";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";

// frames.js (type list, finishes) loads separately; read it lazily
let F = window.UPVCFrames;

/* ---------------- renderer (one, reused) ---------------- */
const canvas = document.createElement("canvas");
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, preserveDrawingBuffer: true, powerPreference: "high-performance" });
renderer.setPixelRatio(1);
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.localClippingEnabled = true;

const pmrem = new THREE.PMREMGenerator(renderer);
const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

/* ---------------- finishes → PBR materials ---------------- */
const FINISH_PBR = {
  white: { color: "#f4f3ef", roughness: 0.38, clearcoat: 0.35, clearcoatRoughness: 0.4 },
  anthracite: { color: "#3a3e44", roughness: 0.5, clearcoat: 0.2, clearcoatRoughness: 0.5 },
  black: { color: "#1c1d20", roughness: 0.55, clearcoat: 0.15, clearcoatRoughness: 0.6 },
  "golden-oak": { wood: ["#a8692f", "#7a4519", "#4e2a0e"], roughness: 0.6 },
  walnut: { wood: ["#5a3720", "#3c2312", "#221308"], roughness: 0.58 },
  silver: { color: "#d3d7dc", metalness: 0.85, roughness: 0.38, env: 2.2 },
  champagne: { color: "#d8c196", metalness: 0.85, roughness: 0.4, env: 2.2 },
};

const GLASS_PBR = {
  clear: { color: "#d7ebf2", opacity: 0.1, roughness: 0.04, env: 1.4 },
  tinted: { color: "#3b4249", opacity: 0.55, roughness: 0.05, env: 1.2 },
  bronze: { color: "#6e4a2a", opacity: 0.5, roughness: 0.05, env: 1.2 },
  reflective: { color: "#2d5d8c", opacity: 0.62, roughness: 0.03, metalness: 0.55, env: 1.8 },
  frosted: { color: "#eef2f5", opacity: 0.86, roughness: 0.9, env: 0.6 },
};

const texCache = {};
function woodTexture(cols, vertical) {
  const key = cols.join() + vertical;
  if (texCache[key]) return texCache[key];
  const S = 512, c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d");
  x.fillStyle = cols[0]; x.fillRect(0, 0, S, S);
  // seeded random so the grain is stable between renders
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  if (!vertical) { x.translate(S, 0); x.rotate(Math.PI / 2); }
  for (let i = 0; i < 260; i++) {
    const px = rnd() * S, w = 0.6 + rnd() * 2.6, dark = rnd() < 0.6;
    x.strokeStyle = dark ? cols[1] : "#d29a5e";
    x.globalAlpha = dark ? 0.25 + rnd() * 0.5 : 0.12 + rnd() * 0.2;
    x.lineWidth = w;
    x.beginPath();
    const amp = 0.4 + rnd() * 2.2, f = (2 * Math.PI * (1 + Math.floor(rnd() * 3))) / S, ph = rnd() * 6;
    for (let y = -8; y <= S + 8; y += 8) {
      const xx = px + Math.sin(y * f + ph) * amp;
      y === -8 ? x.moveTo(xx, y) : x.lineTo(xx, y);
    }
    x.stroke();
  }
  // knots / cathedral figures
  for (let k = 0; k < 2; k++) {
    const cx = S * 0.25 + rnd() * S * 0.5, cy = S * 0.3 + rnd() * S * 0.4;
    x.strokeStyle = cols[2]; x.lineWidth = 1.2;
    for (let r = 0; r < 7; r++) {
      x.globalAlpha = 0.22 - r * 0.025;
      x.beginPath(); x.ellipse(cx, cy, 4 + r * 4, 26 + r * 16, 0, 0, Math.PI * 2); x.stroke();
    }
  }
  // pores
  x.globalAlpha = 0.25; x.fillStyle = cols[2];
  for (let i = 0; i < 2600; i++) x.fillRect(rnd() * S, rnd() * S, 1, 2 + rnd() * 5);
  x.globalAlpha = 1;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1 / 650, 1 / 650); // texture spans 650 mm
  t.anisotropy = 4;
  return (texCache[key] = t);
}

function makeMaterials(finishId, glassId) {
  const f = FINISH_PBR[finishId] || FINISH_PBR.white;
  const fin = F.byId(F.FINISHES, finishId);
  const g = GLASS_PBR[glassId] || GLASS_PBR.clear;
  const M = {};
  if (f.wood) {
    const mk = (v) => new THREE.MeshPhysicalMaterial({ map: woodTexture(f.wood, v), bumpMap: woodTexture(f.wood, v), bumpScale: 0.6, roughness: f.roughness, clearcoat: 0.25, clearcoatRoughness: 0.45 });
    M.profV = mk(true); M.profH = mk(false);
  } else {
    M.profV = M.profH = new THREE.MeshPhysicalMaterial({
      color: f.color, roughness: f.roughness, metalness: f.metalness || 0, envMapIntensity: f.env || 1,
      clearcoat: f.clearcoat || 0, clearcoatRoughness: f.clearcoatRoughness || 0,
    });
  }
  const handleMetal = finishId !== "white";
  M.handle = new THREE.MeshPhysicalMaterial(handleMetal
    ? { color: finishId === "champagne" || f.wood ? "#c9b27e" : (finishId === "silver" ? "#4a4e54" : "#c9ccd0"), metalness: 0.9, roughness: 0.3, envMapIntensity: 2.4 }
    : { color: "#f2f2ef", roughness: 0.3, clearcoat: 0.6, clearcoatRoughness: 0.2 });
  // polished hardware: front-on metal mirrors whatever is behind the viewer, so keep it bright
  M.chrome = new THREE.MeshStandardMaterial({ color: "#f1f3f5", metalness: 0.9, roughness: 0.2, envMapIntensity: 2.8 });
  M.gasket = new THREE.MeshStandardMaterial({ color: "#121316", roughness: 0.85 });
  M.dark = new THREE.MeshStandardMaterial({ color: "#1a1b1e", roughness: 0.9 });
  M.glass = new THREE.MeshPhysicalMaterial({
    color: g.color, transparent: true, opacity: g.opacity, roughness: g.roughness, metalness: g.metalness || 0,
    envMapIntensity: g.env, depthWrite: false, side: THREE.FrontSide,
  });
  M.frostBand = new THREE.MeshStandardMaterial({ color: "#f2f5f7", transparent: true, opacity: 0.8, roughness: 0.95, depthWrite: false });
  M.mesh = new THREE.MeshStandardMaterial({ color: "#26282b", transparent: true, opacity: 0.32, roughness: 1, depthWrite: false });
  M.fin = fin;
  return M;
}

// Planar front projection for every face (incl. bevels and sides), so wood grain runs
// cleanly along each bar instead of smearing across the rounded edges.
const frontUV = {
  generateTopUV(g, v, a, b, c) {
    return [new THREE.Vector2(v[a * 3], v[a * 3 + 1]), new THREE.Vector2(v[b * 3], v[b * 3 + 1]), new THREE.Vector2(v[c * 3], v[c * 3 + 1])];
  },
  generateSideWallUV(g, v, a, b, c, d) {
    return [a, b, c, d].map((i) => new THREE.Vector2(v[i * 3], v[i * 3 + 1]));
  },
};

/* ---------------- geometry helpers (layout in mm, y down like the SVG) ---------------- */
function insetPoly(pts, d) {
  // pts clockwise in y-down space; offset each edge inward by d and intersect neighbours
  const n = pts.length, lines = [];
  // signed area to know orientation
  let a = 0;
  for (let i = 0; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; }
  const sgn = a > 0 ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    const dx = q[0] - p[0], dy = q[1] - p[1], l = Math.hypot(dx, dy) || 1;
    const nx = (-dy / l) * sgn, ny = (dx / l) * sgn; // inward normal
    lines.push({ p: [p[0] + nx * d, p[1] + ny * d], d: [dx, dy] });
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const L1 = lines[(i + n - 1) % n], L2 = lines[i];
    const den = L1.d[0] * L2.d[1] - L1.d[1] * L2.d[0];
    if (Math.abs(den) < 1e-9) { out.push(L2.p); continue; }
    const t = ((L2.p[0] - L1.p[0]) * L2.d[1] - (L2.p[1] - L1.p[1]) * L2.d[0]) / den;
    out.push([L1.p[0] + L1.d[0] * t, L1.p[1] + L1.d[1] * t]);
  }
  return out;
}

function Builder(W, H, M) {
  const group = new THREE.Group();
  const toShape = (pts) => {
    const s = new THREE.Shape();
    pts.forEach(([x, y], i) => (i ? s.lineTo(x, H - y) : s.moveTo(x, H - y)));
    s.closePath();
    return s;
  };
  function prism(pts, zFront, depth, mat, bevel, opts) {
    bevel = Math.max(0.01, bevel == null ? 3 : bevel);
    const shape = toShape(insetPoly(pts, bevel));
    const geo = new THREE.ExtrudeGeometry(shape, { depth: Math.max(0.5, depth - 2 * bevel), bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 5, curveSegments: 6, UVGenerator: frontUV });
    const m = new THREE.Mesh(geo, mat);
    m.position.z = zFront - depth + bevel;
    m.castShadow = !(opts && opts.noShadow); m.receiveShadow = true;
    group.add(m);
    return m;
  }
  const profMat = (w, h) => (h > w ? M.profV : M.profH);
  function bar(x, y, w, h, zFront, depth, bevel) {
    return prism([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], zFront, depth, profMat(w, h), bevel == null ? Math.min(8, Math.min(w, h) * 0.13) : bevel);
  }
  // mitred rectangular frame (four welded bars)
  function frame(x, y, w, h, t, zFront, depth, mat, bevel) {
    const b = bevel == null ? Math.min(9, t * 0.14) : bevel;
    const X2 = x + w, Y2 = y + h;
    const top = [[x, y], [X2, y], [X2 - t, y + t], [x + t, y + t]];
    const bot = [[x + t, Y2 - t], [X2 - t, Y2 - t], [X2, Y2], [x, Y2]];
    const lef = [[x, y], [x + t, y + t], [x + t, Y2 - t], [x, Y2]];
    const rig = [[X2 - t, y + t], [X2, y], [X2, Y2], [X2 - t, Y2 - t]];
    prism(top, zFront, depth, mat || M.profH, b);
    prism(bot, zFront, depth, mat || M.profH, b);
    prism(lef, zFront, depth, mat || M.profV, b);
    prism(rig, zFront, depth, mat || M.profV, b);
  }
  // a glazed unit: glass + black gasket + bevelled glazing bead, recessed behind the frame face
  function glazing(x, y, w, h, zFace, bead) {
    bead = bead == null ? 22 : bead;
    const gz = zFace - 34;
    pane(x, y, w, h, gz);
    frame(x, y, w, h, 6, gz + 7, 10, M.gasket, 1.5);
    frame(x - 1, y - 1, w + 2, h + 2, bead, zFace - 10, 26, null, 5);
  }
  function pane(x, y, w, h, z) {
    const geo = new THREE.PlaneGeometry(w, h);
    const m = new THREE.Mesh(geo, M.glass);
    m.position.set(x + w / 2, H - (y + h / 2), z);
    m.renderOrder = 2;
    group.add(m);
    return m;
  }
  // sash = mitred frame + glazing; returns inner rect
  function sash(x, y, w, h, t, zFront, depth) {
    frame(x, y, w, h, t, zFront, depth || 62);
    glazing(x + t, y + t, w - 2 * t, h - 2 * t, zFront);
  }
  function roundedPrism(x, y, w, h, r, zFront, depth, mat, bevel) {
    const s = new THREE.Shape();
    const X = x, Y = H - y - h; // bottom-left in y-up
    r = Math.min(r, w / 2, h / 2);
    s.moveTo(X + r, Y); s.lineTo(X + w - r, Y); s.quadraticCurveTo(X + w, Y, X + w, Y + r);
    s.lineTo(X + w, Y + h - r); s.quadraticCurveTo(X + w, Y + h, X + w - r, Y + h);
    s.lineTo(X + r, Y + h); s.quadraticCurveTo(X, Y + h, X, Y + h - r);
    s.lineTo(X, Y + r); s.quadraticCurveTo(X, Y, X + r, Y);
    bevel = bevel == null ? Math.min(r * 0.6, 4) : bevel;
    const geo = new THREE.ExtrudeGeometry(s, { depth: Math.max(0.5, depth - 2 * bevel), bevelEnabled: true, bevelThickness: bevel, bevelSize: Math.min(bevel, r * 0.9), bevelSegments: 4, curveSegments: 10 });
    const m = new THREE.Mesh(geo, mat);
    m.position.z = zFront - depth + bevel;
    m.castShadow = true; m.receiveShadow = true;
    group.add(m);
    return m;
  }
  // window espagnolette handle (vertical): base rose + grip
  function handleV(cx, cy, len, zFace) {
    const bw = 30, bl = 74;
    roundedPrism(cx - bw / 2, cy - bl / 2, bw, bl, 12, zFace + 10, 12, M.handle);
    const gw = 22;
    roundedPrism(cx - gw / 2, cy - 18, gw, len, 11, zFace + 30, 18, M.handle, 6);
  }
  // sliding pull handle: long recessed grip
  function pullV(cx, cy, len, zFace) {
    roundedPrism(cx - 13, cy - len / 2, 26, len, 13, zFace + 16, 16, M.handle, 5);
  }
  // door lever on a back-plate
  function lever(cx, cy, len, left, zFace) {
    roundedPrism(cx - 18, cy - 70, 36, 200, 14, zFace + 10, 10, M.handle);
    const x0 = left ? cx - len : cx - 9;
    roundedPrism(x0, cy - 11, len + 9, 22, 11, zFace + 36, 18, M.handle, 6);
    roundedPrism(cx - 9, cy + 60, 18, 26, 6, zFace + 14, 6, M.dark, 1.5); // key cylinder
  }
  return { group, prism, bar, frame, glazing, pane, sash, handleV, pullV, lever, roundedPrism, M };
}

/* ---------------- product types ---------------- */
function buildProduct(typeId, M) {
  const type = F.byId(F.TYPES, typeId);
  const W = type.w, H = type.h;
  const B = Builder(W, H, M);
  const { frame, sash, bar, glazing, pane, handleV, pullV, lever, roundedPrism, prism } = B;
  const Z = 0; // outer frame face

  switch (type.id) {
    case "sliding-window": {
      const t = 68, s = 58, ov = 44;
      const inner = W - 2 * t, sw = inner / 2 + ov / 2, sy = t + 4, sh = H - 2 * t - 8;
      // tracks
      bar(t, H - t - 4, inner, 10, Z - 50, 20, 1.5);
      sash(t, sy, sw, sh, s, Z - 20, 50);            // inner/back sash (left)
      sash(W - t - sw, sy, sw, sh, s, Z - 8, 50);   // front sash (right)
      pullV(t + s / 2, H / 2, 170, Z - 20);
      pullV(W - t - s / 2, H / 2, 170, Z - 8);
      frame(0, 0, W, H, t, Z, 72);
      break;
    }
    case "casement-window": {
      const t = 68, s = 64, m = 64, tr = Math.round(H * 0.3);
      glazing(t, t, W - 2 * t, tr - t, Z);
      bar(t, tr, W - 2 * t, m, Z, 70);
      const sh = H - tr - m - t, sw = (W - 2 * t - m) / 2;
      sash(t, tr + m, sw, sh, s, Z - 12, 66);
      sash(t + sw + m, tr + m, sw, sh, s, Z - 12, 66);
      bar(t + sw, tr + m, m, sh, Z, 70);
      handleV(t + sw - s / 2, tr + m + sh / 2, 150, Z - 12);
      handleV(t + sw + m + s / 2, tr + m + sh / 2, 150, Z - 12);
      frame(0, 0, W, H, t, Z, 72);
      break;
    }
    case "fixed-window": {
      const t = 78;
      glazing(t, t, W - 2 * t, H - 2 * t, Z, 30);
      frame(0, 0, W, H, t, Z, 72);
      break;
    }
    case "sliding-door": {
      const t = 80, s = 72, ov = 50, n = 3;
      const inner = W - 2 * t, sw = (inner + ov * (n - 1)) / n;
      bar(t, H - t - 6, inner, 14, Z - 60, 20, 2);
      for (let i = 0; i < n; i++) {
        const x = t + i * (sw - ov);
        sash(x, t + 6, sw, H - 2 * t - 12, s, Z - 8 - (i % 2) * 18, 56);
      }
      pullV(t + sw - s / 2, H * 0.52, 340, Z - 8);
      pullV(t + 2 * (sw - ov) + s / 2, H * 0.52, 340, Z - 8);
      frame(0, 0, W, H, t, Z, 80);
      break;
    }
    case "french-door": {
      const t = 80, s = 92, bp = Math.round(H * 0.2);
      const lw = (W - 2 * t) / 2;
      for (let i = 0; i < 2; i++) {
        const x = t + i * lw, y = t, h = H - 2 * t;
        frame(x, y, lw, h, s, Z + 8, 76);
        const ih = h - 2 * s - bp - s * 0.6;
        glazing(x + s, y + s, lw - 2 * s, ih, Z + 8);
        // mid rail + raised bottom panel
        bar(x + s, y + s + ih, lw - 2 * s, s * 0.6, Z + 8, 76);
        const py = y + s + ih + s * 0.6, ph = h - s - (py - y);
        bar(x + s, py, lw - 2 * s, ph, Z - 6, 40);
        prism([[x + s + 40, py + 40], [x + lw - s - 40, py + 40], [x + lw - s - 40, py + ph - 40], [x + s + 40, py + ph - 40]], Z + 2, 20, M.profH, 10);
      }
      lever(W / 2 - s / 2, H * 0.5, 120, true, Z + 8);
      lever(W / 2 + s / 2, H * 0.5, 120, false, Z + 8);
      frame(0, 0, W, H, t, Z, 72);
      break;
    }
    case "balcony": {
      const t = 46, n = 5, s = 32, ov = 22, top = 74, bot = 92;
      const inner = W - 2 * t, pw = (inner + ov * (n - 1)) / n;
      bar(t, H - bot - 4, inner, 10, Z - 50, 16, 1.5);
      for (let i = 0; i < n; i++) sash(t + i * (pw - ov), top + 4, pw, H - top - bot - 8, s, Z - 8 - (i % 2) * 14, 36);
      bar(0, 0, W, top, Z, 70); bar(0, H - bot, W, bot, Z, 70);
      bar(0, top, t, H - top - bot, Z, 70); bar(W - t, top, t, H - top - bot, Z, 70);
      break;
    }
    case "partition": {
      const t = 36, n = 4, mw = (W - 2 * t) / n, band0 = H * 0.42, band1 = H * 0.5;
      for (let i = 0; i < n; i++) {
        const x = t + i * mw;
        pane(x, t, mw, H - 2 * t, Z - 30);
        const fb = new THREE.Mesh(new THREE.PlaneGeometry(mw, band1 - band0), M.frostBand);
        fb.position.set(x + mw / 2, H - (band0 + band1) / 2, Z - 29); fb.renderOrder = 3; B.group.add(fb);
        if (i > 0) bar(x - t / 2, t, t, H - 2 * t, Z, 60);
      }
      const dx = t + (n - 1) * mw;
      roundedPrism(dx + 70, H * 0.3, 24, H * 0.4, 12, Z + 40, 20, M.chrome, 6);
      roundedPrism(dx + 66, H * 0.34, 32, 30, 6, Z + 20, 50, M.chrome, 4);
      roundedPrism(dx + 66, H * 0.66 - 30, 32, 30, 6, Z + 20, 50, M.chrome, 4);
      frame(0, 0, W, H, t, Z, 60);
      break;
    }
    case "jali-door": {
      const t = 84, rail = 84;
      const ix = t, iy = t, iw = W - 2 * t, ih = H - 2 * t;
      // mosquito mesh behind the jali
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(iw, ih), M.mesh);
      mesh.position.set(ix + iw / 2, H - (iy + ih / 2), Z - 40); mesh.renderOrder = 2; B.group.add(mesh);
      // diamond jali bars, clipped to the opening
      const planes = [
        new THREE.Plane(new THREE.Vector3(1, 0, 0), -ix), new THREE.Plane(new THREE.Vector3(-1, 0, 0), ix + iw),
        new THREE.Plane(new THREE.Vector3(0, 1, 0), -(H - iy - ih)), new THREE.Plane(new THREE.Vector3(0, -1, 0), H - iy),
      ];
      const jm = M.profV.clone(); jm.clippingPlanes = planes; jm.clipShadows = true;
      const step = 150, bw = 16, len = Math.hypot(iw, ih) * 1.6;
      const geo = new THREE.BoxGeometry(len, bw, 12);
      for (const dir of [1, -1]) {
        for (let k = -len; k < len; k += step) {
          const m = new THREE.Mesh(geo, jm);
          m.rotation.z = dir * Math.PI / 4;
          m.position.set(ix + iw / 2 - dir * k / Math.SQRT2, H - (iy + ih / 2) + k / Math.SQRT2, Z - 22 - (dir > 0 ? 0 : 8));
          m.castShadow = m.receiveShadow = true;
          B.group.add(m);
        }
      }
      bar(t, H / 2 - rail / 2, iw, rail, Z - 4, 50);
      lever(W - t - 10, H / 2, 110, true, Z);
      frame(0, 0, W, H, t, Z, 60);
      break;
    }
    case "bifold-door": {
      const t = 70, s = 66, n = 5;
      const inner = W - 2 * t, pw = inner / n;
      for (let i = 0; i < n; i++) {
        const x = t + i * pw;
        sash(x + 2, t + 4, pw - 4, H - 2 * t - 8, s, Z - 6, 60);
        if (i > 0) for (const hy of [H * 0.14, H * 0.5, H * 0.86]) roundedPrism(x - 9, hy - 34, 18, 68, 8, Z + 2, 14, M.handle, 3);
      }
      handleV(t + 2 * pw - s / 2, H * 0.52, 220, Z - 6);
      bar(t, H - t - 6, inner, 12, Z - 62, 16, 2);
      frame(0, 0, W, H, t, Z, 76);
      break;
    }
    case "shower": {
      const base = 40, split = W * 0.42;
      const glassBox = (x, y, w, h) => {
        pane(x, y, w, h, Z - 10);
        // visible glass edge (greenish polished edge)
        const edge = new THREE.MeshStandardMaterial({ color: "#a9c9be", transparent: true, opacity: 0.55, roughness: 0.2, depthWrite: false });
        for (const r of [[x, y, w, 8], [x, y + h - 8, w, 8], [x, y, 8, h], [x + w - 8, y, 8, h]]) {
          const m = new THREE.Mesh(new THREE.PlaneGeometry(r[2], r[3]), edge);
          m.position.set(r[0] + r[2] / 2, H - (r[1] + r[3] / 2), Z - 9); m.renderOrder = 3; B.group.add(m);
        }
      };
      glassBox(0, 26, split - 8, H - base - 26);
      glassBox(split + 8, 26, W - split - 8, H - base - 26);
      roundedPrism(0, 0, W, 28, 4, Z + 4, 40, M.chrome, 3);
      roundedPrism(0, H - base, W, base, 4, Z + 2, 50, M.chrome, 3);
      for (const hy of [H * 0.18, H * 0.76]) roundedPrism(split - 40, hy - 42, 80, 84, 12, Z + 14, 34, M.chrome, 5);
      roundedPrism(split + 90, H * 0.36, 26, H * 0.26, 13, Z + 54, 20, M.chrome, 6);
      roundedPrism(split + 84, H * 0.38, 38, 26, 8, Z + 34, 44, M.chrome, 4);
      roundedPrism(split + 84, H * 0.6 - 26, 38, 26, 8, Z + 34, 44, M.chrome, 4);
      break;
    }
    case "louvers": {
      const n = 14, gap = 22, sw = (W - gap * (n + 1)) / n;
      const back = new THREE.Mesh(new THREE.PlaneGeometry(W, H), M.dark);
      back.position.set(W / 2, H / 2, Z - 80); back.receiveShadow = true; B.group.add(back);
      for (let i = 0; i < n; i++) {
        const x = gap + i * (sw + gap);
        prism([[x, 0], [x + sw, 0], [x + sw, H], [x, H]], Z, 50, M.profV, 6);
      }
      break;
    }
  }

  if (type.id === "sliding-window" || type.id === "casement-window" || type.id === "fixed-window") {
    // projecting sill
    bar(-4, H - 14, W + 8, 14, Z + 18, 90, 3);
  }
  return { group: B.group, W, H };
}

/* ---------------- render ---------------- */
function render(typeId, opts) {
  opts = opts || {};
  F = window.UPVCFrames;
  const M = makeMaterials(opts.finish, opts.glass);
  const { group, W, H } = buildProduct(typeId, M);
  const w = Math.round(opts.width || 1200), h = Math.round(opts.height || (w * H) / W);

  const scene = new THREE.Scene();
  scene.environment = envTex;
  scene.environmentIntensity = 0.62;
  scene.add(group);

  // "frame": everything except the glass (the site tints glass itself, so one image serves every glass type)
  // "mask": white where glass is visible, black where anything covers it
  if (opts.pass === "frame") M.glass.visible = false;
  if (opts.pass === "mask") {
    const white = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    const black = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false });
    group.traverse((o) => { if (o.isMesh) { o.material = o.material === M.glass ? white : black; o.renderOrder = 0; } });
  }

  // soft key light from upper left, slightly in front
  const key = new THREE.DirectionalLight(0xfffaf3, 2.1);
  const span = Math.max(W, H);
  key.position.set(W / 2 - span * 0.45, H / 2 + span * 1.1, span * 0.95);
  key.target.position.set(W / 2, H / 2, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.radius = 4;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.6;
  const sc = key.shadow.camera;
  sc.left = -span; sc.right = span; sc.top = span; sc.bottom = -span; sc.near = 10; sc.far = span * 5;
  scene.add(key, key.target);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x6f675f, 0.3));

  const cam = new THREE.OrthographicCamera(0, W, H, 0, 1, 5000);
  cam.position.set(0, 0, 2000);

  renderer.setSize(w, h, false);
  renderer.render(scene, cam);

  const out = document.createElement("canvas");
  out.width = w; out.height = h;
  out.getContext("2d").drawImage(canvas, 0, 0);

  // free GPU memory for this product
  group.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  for (const k in M) if (M[k] && M[k].isMaterial) M[k].dispose();
  return out;
}

/* ---------------- sample scenes ----------------
   A simple, matching room for every product, rendered in 3D so the opening is
   exactly the product's size: a plain living-room wall for windows, a garden
   door for doors, a bathroom alcove for the shower, an office for partitions…
   Units are metres. Returns { canvas, corners } where corners are the opening
   (TL, TR, BR, BL) in image-normalised coordinates. */
const SCENE_KIND = {
  "sliding-window": "living", "casement-window": "living", "fixed-window": "living",
  "sliding-door": "door", "french-door": "door", "bifold-door": "door",
  balcony: "balcony", partition: "office", "jali-door": "entrance", shower: "bathroom", louvers: "feature",
};
const SILL = { "sliding-window": 0.9, "casement-window": 0.8, "fixed-window": 0.9, balcony: 1.0 };

function seeded(seed) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
}
function canvasTexture(w, h, paint, metres, srgb) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  // a CPU-backed canvas: uploading a GPU canvas drawn with ctx.filter broke the whole WebGL frame
  paint(c.getContext("2d", { willReadFrequently: true }), w, h);
  const t = new THREE.CanvasTexture(c);
  if (srgb !== false) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  t.userData.tm = Array.isArray(metres) ? metres : [metres, metres];
  return t;
}
const sceneTex = {};
function plasterTex(base) {
  return sceneTex["pl" + base] || (sceneTex["pl" + base] = canvasTexture(512, 512, (x, w, h) => {
    const r = seeded(11);
    x.fillStyle = base; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 9000; i++) {
      x.fillStyle = r() < 0.5 ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.035)";
      const s = 1 + r() * 3; x.fillRect(r() * w, r() * h, s, s);
    }
  }, 1.4));
}
function woodFloorTex() {
  return sceneTex.wood || (sceneTex.wood = canvasTexture(1024, 1024, (x, w, h) => {
    const r = seeded(29), cols = 6, pw = w / cols;
    const tones = ["#a88565", "#9a7757", "#b08e6c", "#927052", "#a17e5f"];
    for (let i = 0; i < cols; i++) {
      let y = -r() * h;
      while (y < h) {
        const len = h * (0.45 + r() * 0.55);
        x.fillStyle = tones[Math.floor(r() * tones.length)];
        x.fillRect(i * pw, y, pw, len);
        // grain
        for (let k = 0; k < 26; k++) {
          const gx = i * pw + r() * pw;
          x.strokeStyle = r() < 0.6 ? "rgba(90,55,25,0.25)" : "rgba(235,200,150,0.18)";
          x.lineWidth = 0.6 + r() * 1.8;
          x.beginPath(); x.moveTo(gx, y); x.bezierCurveTo(gx + r() * 4 - 2, y + len * 0.3, gx + r() * 4 - 2, y + len * 0.6, gx + r() * 3 - 1.5, y + len); x.stroke();
        }
        x.fillStyle = "rgba(40,25,12,0.55)"; x.fillRect(i * pw, y, pw, 2); // end joint
        y += len;
      }
      x.fillStyle = "rgba(40,25,12,0.5)"; x.fillRect(i * pw, 0, 2, h); // long seam
    }
  }, 1.2));
}
function tileTex(key, tw, th, colors, grout, veins) {
  // canvas holds 2 x 2 tiles
  return sceneTex[key] || (sceneTex[key] = canvasTexture(1024, Math.round(1024 * th / tw), (x, w, h) => {
    const r = seeded(key.length * 97 + 5), cw = w / 2, ch = h / 2;
    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      x.fillStyle = colors[Math.floor(r() * colors.length)];
      x.fillRect(i * cw, j * ch, cw, ch);
      for (let k = 0; k < 1500; k++) { x.fillStyle = r() < 0.5 ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.04)"; x.fillRect(i * cw + r() * cw, j * ch + r() * ch, 2, 2); }
      if (veins) {
        x.save(); x.beginPath(); x.rect(i * cw, j * ch, cw, ch); x.clip();
        for (let v = 0; v < 4; v++) {
          x.strokeStyle = `rgba(120,120,125,${0.08 + r() * 0.12})`; x.lineWidth = 1 + r() * 2.5;
          x.beginPath(); x.moveTo(i * cw + r() * cw, j * ch);
          x.bezierCurveTo(i * cw + r() * cw, j * ch + ch * 0.3, i * cw + r() * cw, j * ch + ch * 0.7, i * cw + r() * cw, j * ch + ch); x.stroke();
        }
        x.restore();
      }
    }
    x.fillStyle = grout;
    const gw = Math.max(3, w * 0.006);
    for (let i = 0; i <= 2; i++) { x.fillRect(i * cw - gw / 2, 0, gw, h); x.fillRect(0, i * ch - gw / 2, w, gw); }
  }, [tw * 2, th * 2]));
}
function carpetTex() {
  return sceneTex.carpet || (sceneTex.carpet = canvasTexture(512, 512, (x, w, h) => {
    const r = seeded(3);
    x.fillStyle = "#9a9ea3"; x.fillRect(0, 0, w, h);
    for (let i = 0; i < 30000; i++) { x.fillStyle = r() < 0.5 ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.08)"; x.fillRect(r() * w, r() * h, 1.5, 1.5); }
  }, 0.8));
}
function backdropTex(kind) {
  const key = "bd" + kind;
  if (sceneTex[key]) return sceneTex[key];
  const t = canvasTexture(2048, 1024, (x, w, h) => {
    const r = seeded(kind.length * 31 + 7);
    const hz = h * 0.5; // horizon at camera height
    let g = x.createLinearGradient(0, 0, 0, hz);
    g.addColorStop(0, "#6fa3d6"); g.addColorStop(0.7, "#b9d4ea"); g.addColorStop(1, "#e3edf3");
    x.fillStyle = g; x.fillRect(0, 0, w, hz + 2);
    x.filter = "blur(14px)";
    for (let i = 0; i < 18; i++) { // soft clouds
      x.fillStyle = `rgba(255,255,255,${0.35 + r() * 0.4})`;
      x.beginPath(); x.ellipse(r() * w, r() * hz * 0.7, 60 + r() * 160, 18 + r() * 34, 0, 0, Math.PI * 2); x.fill();
    }
    x.filter = "blur(2.5px)";
    const city = kind === "balcony" || kind === "office";
    // distant buildings
    for (let i = 0; i < (city ? 26 : 12); i++) {
      const bw = 50 + r() * 140, bh = (city ? 80 : 30) + r() * (city ? 230 : 110), bx = r() * w;
      const tone = 200 + Math.floor(r() * 35);
      x.fillStyle = `rgb(${tone},${tone - 4},${tone - 10})`;
      x.fillRect(bx, hz - bh, bw, bh + 40);
      x.fillStyle = "rgba(90,110,130,0.35)";
      for (let wy = hz - bh + 10; wy < hz + 20; wy += 16) for (let wx = bx + 8; wx < bx + bw - 8; wx += 14) x.fillRect(wx, wy, 7, 8);
    }
    // trees
    for (let i = 0; i < 70; i++) {
      const tx = r() * w, ty = hz + 10 + r() * (city ? 50 : 90), s = 30 + r() * 70;
      const gcol = ["#4f7442", "#5d8550", "#3f6338", "#6b9058"][Math.floor(r() * 4)];
      x.fillStyle = gcol;
      for (let k = 0; k < 6; k++) { x.beginPath(); x.arc(tx + (r() - 0.5) * s, ty - r() * s, s * (0.35 + r() * 0.3), 0, Math.PI * 2); x.fill(); }
    }
    // ground: lawn for doors, hazy city below a balcony
    g = x.createLinearGradient(0, hz + 60, 0, h);
    if (city) { g.addColorStop(0, "#a9aeaa"); g.addColorStop(1, "#8d918c"); } else { g.addColorStop(0, "#6f9a55"); g.addColorStop(1, "#557d40"); }
    x.fillStyle = g; x.fillRect(0, hz + 60, w, h);
    x.filter = "none";
  }, 1);
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return (sceneTex[key] = t);
}

// world-space UVs for a box, so textures keep their real size and line up across pieces
function worldUV(geo, tm) {
  const p = geo.attributes.position, n = geo.attributes.normal, uv = geo.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i));
    let u, v;
    if (ax > 0.5) { u = p.getZ(i); v = p.getY(i); } else if (ay > 0.5) { u = p.getX(i); v = p.getZ(i); } else { u = p.getX(i); v = p.getY(i); }
    uv.setXY(i, u / tm[0], v / tm[1]);
  }
  uv.needsUpdate = true;
}
function sceneMat(o) {
  const m = new THREE.MeshStandardMaterial(Object.assign({ roughness: 0.9 }, o));
  m.userData.tm = (o.map && o.map.userData.tm) || [1, 1];
  return m;
}
function box(group, x0, x1, y0, y1, z0, z1, mat, shadow) {
  if (x1 - x0 <= 0 || y1 - y0 <= 0 || z1 - z0 <= 0) return null;
  const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
  g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  worldUV(g, mat.userData.tm || [1, 1]);
  const m = new THREE.Mesh(g, mat);
  m.castShadow = shadow !== false; m.receiveShadow = true;
  group.add(m);
  return m;
}
function plant(group, x, z, scale) {
  // a tall matte ceramic vase with a few dried stems: simple, and it reads as real
  const s = scale || 1;
  const prof = [[0, 0], [0.1, 0], [0.13, 0.04], [0.16, 0.18], [0.15, 0.32], [0.09, 0.46], [0.065, 0.54], [0.075, 0.58], [0.07, 0.585]]
    .map(([r, y]) => new THREE.Vector2(r * s, y * s)).reverse(); // top-down profile gives outward normals
  const vase = new THREE.Mesh(new THREE.LatheGeometry(prof, 64), new THREE.MeshStandardMaterial({ color: "#d8cfc2", roughness: 0.5 }));
  vase.position.set(x, 0, z); vase.castShadow = vase.receiveShadow = true; group.add(vase);
  const stemMat = new THREE.MeshStandardMaterial({ color: "#8a6f4e", roughness: 0.8 });
  const budMat = new THREE.MeshStandardMaterial({ color: "#c9b28c", roughness: 0.9 });
  const r = seeded(23);
  for (let i = 0; i < 9; i++) {
    const len = (0.55 + r() * 0.5) * s, tilt = (r() - 0.5) * 0.7, turn = r() * Math.PI * 2;
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.004 * s, 0.006 * s, len, 6), stemMat);
    stem.geometry.translate(0, len / 2, 0);
    stem.position.set(x, 0.5 * s, z);
    stem.rotation.set(Math.sin(turn) * tilt, 0, Math.cos(turn) * tilt);
    group.add(stem);
    for (let k = 0; k < 6; k++) { // seed heads along the top of each stem
      const t = 0.6 + k * 0.07, bud = new THREE.Mesh(new THREE.SphereGeometry(0.012 * s, 8, 6), budMat);
      bud.scale.set(1, 1.6, 1);
      bud.position.set((r() - 0.5) * 0.03 * s, len * t, (r() - 0.5) * 0.03 * s);
      stem.add(bud);
    }
  }
}

function buildScene(typeId) {
  const type = F.byId(F.TYPES, typeId);
  const kind = SCENE_KIND[type.id] || "living";
  const ow = type.w / 1000, oh = type.h / 1000;
  const T = 0.23; // wall thickness
  const sill = SILL[type.id] || 0;
  const HR = Math.max(2.8, sill + oh + 0.45); // room height
  const ox0 = -ow / 2, ox1 = ow / 2, oy0 = sill, oy1 = sill + oh;
  const g = new THREE.Group();

  // materials per scene
  const M = {};
  const wallCol = { living: "#f1eee9", door: "#f0ede7", balcony: "#eeebe5", office: "#f2f3f3", entrance: "#efebe4", bathroom: "#ece9e3", feature: "#efebe5" }[kind];
  M.wall = sceneMat({ map: plasterTex(wallCol), roughness: 0.95 });
  if (kind === "bathroom") {
    M.wall = sceneMat({ map: tileTex("bathwall", 0.3, 0.6, ["#efece6", "#ebe8e1", "#f2efe9"], "#d9d4cb"), roughness: 0.22 });
    M.alcove = sceneMat({ map: tileTex("bathaccent", 0.6, 0.3, ["#7d8a86", "#76837f", "#83908b"], "#5f6a66", true), roughness: 0.25 });
  }
  M.floor = kind === "living" || kind === "door" || kind === "feature" ? sceneMat({ map: woodFloorTex(), roughness: 0.5 })
    : kind === "office" ? sceneMat({ map: carpetTex(), roughness: 1 })
    : kind === "bathroom" ? sceneMat({ map: tileTex("bathfloor", 0.6, 0.6, ["#b9b4ab", "#b3aea5", "#bfbab1"], "#9c978e", true), roughness: 0.3 })
    : sceneMat({ map: tileTex("stone" + kind, 0.6, 0.6, ["#e4e0d8", "#dedad1", "#e9e5de"], "#c9c3b8", true), roughness: 0.35 });
  M.trim = sceneMat({ color: "#f4f2ee", roughness: 0.6 });
  M.marble = sceneMat({ map: tileTex("sillmarble", 1.2, 0.6, ["#eeeae4"], "#eeeae4", true), roughness: 0.25 });
  M.ceiling = sceneMat({ color: "#f6f4ef", roughness: 1, emissive: "#d9d4cb", emissiveIntensity: 0.35 });
  M.terrace = sceneMat({ map: tileTex("terrace", 0.6, 0.6, ["#9d968a", "#958e83", "#a39c90"], "#7c766c"), roughness: 0.85 });

  // floor, ceiling
  const back = kind === "office" ? -T - 4.7 : -T;
  box(g, -9, 9, -0.05, 0, back, 9, M.floor, false);
  box(g, -9, 9, HR, HR + 0.05, back, 9, M.ceiling, false);

  // front wall with the opening (louvers mount on a solid wall)
  const solid = kind === "feature";
  if (solid) box(g, -9, 9, 0, HR, -T, 0, M.wall);
  else {
    box(g, -9, ox0, 0, HR, -T, 0, M.wall);
    box(g, ox1, 9, 0, HR, -T, 0, M.wall);
    box(g, ox0, ox1, oy1, HR, -T, 0, M.wall);
    if (oy0 > 0) box(g, ox0, ox1, 0, oy0, -T, 0, M.wall);
  }
  // skirting (not across door openings)
  if (kind !== "bathroom") {
    const sk = (a, b) => box(g, a, b, 0, 0.09, 0, 0.014, M.trim);
    if (oy0 > 0 || solid) sk(-9, 9); else { sk(-9, ox0); sk(ox1, 9); }
  }

  let lookY = (oy0 + oy1) / 2;
  const outside = kind === "living" || kind === "door" || kind === "balcony" || kind === "entrance";

  if (kind === "living" || kind === "balcony") {
    // marble inner sill
    box(g, ox0 - 0.05, ox1 + 0.05, oy0 - 0.03, oy0, -T, 0.04, M.marble);
    if (kind === "living") plant(g, ox1 + 0.38, 0.45, 1.1);
    else plant(g, ox0 - 0.5, 0.5, 1.2);
  }
  if (kind === "door" || kind === "entrance") {
    box(g, ox0, ox1, -0.004, 0.012, -T, 0, M.marble); // threshold
    box(g, -9, 9, -0.1, -0.02, -7, -T, M.terrace, false); // terrace outside
    if (kind === "door") plant(g, ox1 + 0.6, 0.5, 1.25);
    else {
      const mat = sceneMat({ color: "#6d5a48", roughness: 1 });
      box(g, -0.4, 0.4, 0, 0.012, 0.15, 0.65, mat); // door mat
    }
  }
  if (kind === "bathroom") {
    // shower alcove behind the opening
    const D = 1.0, z1 = -T, z0 = -T - D;
    box(g, ox0 - 0.1, ox1 + 0.1, 0, HR, z0 - 0.1, z0, M.alcove);
    box(g, ox0 - 0.1, ox0, 0, HR, z0, z1, M.alcove);
    box(g, ox1, ox1 + 0.1, 0, HR, z0, z1, M.alcove);
    box(g, ox0, ox1, oy1, HR, z0, z1, M.ceiling);
    const chrome = new THREE.MeshStandardMaterial({ color: "#eef0f2", metalness: 1, roughness: 0.12 });
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.35, 16), chrome);
    arm.rotation.x = Math.PI / 2; arm.position.set(0, 2.0, z0 + 0.17); g.add(arm);
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.015, 40), chrome);
    head.position.set(0, 1.98, z0 + 0.33); head.castShadow = true; g.add(head);
    const mix = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.06, 24), chrome);
    mix.rotation.x = Math.PI / 2; mix.position.set(0, 1.1, z0 + 0.03); g.add(mix);
    box(g, -0.25, 0.25, 1.25, 1.55, z0 - 0.08, z0 + 0.001, sceneMat({ color: "#59625f", roughness: 0.5 })); // niche
    box(g, ox0, ox1, 0, 0.02, z0, z1, M.floor); // tray
    box(g, -0.35, 0.35, 0, 0.01, 0.15, 0.6, sceneMat({ color: "#dfe6e4", roughness: 1 })); // bath mat
  }
  if (kind === "office") {
    const D = 4.5, z0 = -T - D;
    // far wall, with a window for daylight
    const wy0 = 0.9, wy1 = HR - 0.3, wx = 2.2;
    box(g, -9, -wx / 2, 0, HR, z0 - 0.1, z0, M.wall); box(g, wx / 2, 9, 0, HR, z0 - 0.1, z0, M.wall);
    box(g, -wx / 2, wx / 2, 0, wy0, z0 - 0.1, z0, M.wall); box(g, -wx / 2, wx / 2, wy1, HR, z0 - 0.1, z0, M.wall);
    const wood = sceneMat({ color: "#a17a55", roughness: 0.55 }), dark = sceneMat({ color: "#2b2d31", roughness: 0.6 });
    box(g, -0.9, 0.9, 0.72, 0.75, z0 + 1.4, z0 + 2.4, wood);
    for (const lx of [-0.8, 0.8]) box(g, lx - 0.03, lx + 0.03, 0, 0.72, z0 + 1.5, z0 + 2.3, dark);
    plant(g, 1.4, z0 + 0.5, 1.2);
    // ceiling light panels
    const glow = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 3 });
    for (const pz of [z0 + 1.2, z0 + 3]) { const p = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 0.6), glow); p.rotation.x = Math.PI / 2; p.position.set(0, HR - 0.01, pz); g.add(p); }
  }
  if (kind === "feature") {
    // a low bench beside the louvre panel
    box(g, ox1 + 0.25, ox1 + 1.65, 0, 0.42, 0.02, 0.45, sceneMat({ color: "#2f3236", roughness: 0.55 }));
    plant(g, ox0 - 0.55, 0.45, 1.15);
    lookY = Math.min(lookY, 1.25);
  }

  const camY = Math.max(1.15, Math.min(1.55, lookY)); // camera height (eye level)
  // what is seen through the opening
  if (outside || kind === "office") {
    const city = kind === "balcony" || kind === "office";
    const view = VIEWS[city ? "city" : "garden"];
    // size and height chosen so the photo's horizon sits at eye level, like a real view
    const bw = city ? 26 : 16, bh = bw * view.image.height / view.image.width;
    const bd = new THREE.Mesh(new THREE.PlaneGeometry(bw, bh), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: view, emissiveIntensity: city ? 1.5 : 1.35 }));
    bd.position.set(0, city ? camY + 0.5 : camY + 0.12 * bh, city ? -16 : -11);
    g.add(bd);
  }

  // camera: level (architectural), slightly off-centre so one reveal shows
  const land = ow / oh >= 0.95;
  const iw = land ? 1600 : 1200, ih = land ? 1200 : 1600, aspect = iw / ih;
  const fov = 46;
  const tanH = Math.tan(THREE.MathUtils.degToRad(fov / 2));
  const fill = 0.5;
  const needH = (oh / 2 + Math.abs(lookY - camY)) / (tanH * fill);
  const needW = (ow / 2) / (tanH * aspect * fill);
  const needFloor = (camY + 0.12) / tanH; // always show a strip of floor: it reads as a room
  const dist = Math.max(needH, needW, needFloor, 1.6);
  const cam = new THREE.PerspectiveCamera(fov, aspect, 0.05, 80);
  cam.position.set(ow * 0.08, camY, dist);
  cam.lookAt(ow * 0.08, camY, 0);
  cam.updateMatrixWorld();

  // lights (path traced: everything bounces, so a little light goes a long way)
  const scene = new THREE.Scene();
  const sky = new GradientEquirectTexture(256);
  sky.topColor.set(0xf3f5f8);
  sky.bottomColor.set(0x8d7f70);
  sky.exponent = 1.6;
  sky.update();
  scene.environment = sky;
  scene.environmentIntensity = kind === "bathroom" ? 0.55 : 0.45;
  scene.add(g);
  // soft ceiling light above the camera side of the room
  const panel = new THREE.RectAreaLight(0xfff8f0, kind === "bathroom" ? 12 : kind === "office" || kind === "feature" ? 15 : 8, 1.8, 1.2);
  panel.position.set(-0.4, HR - 0.02, Math.min(dist * 0.55, 3));
  panel.rotation.x = -Math.PI / 2;
  scene.add(panel);
  if (kind === "bathroom") {
    const down = new THREE.RectAreaLight(0xfff6ea, 12, 0.6, 0.6);
    down.position.set(0, HR - 0.02, -T - 0.5); down.rotation.x = -Math.PI / 2;
    scene.add(down);
  }
  if (outside || kind === "office" || kind === "feature") {
    // sunlight from outside falls through the opening onto the floor
    const sun = new THREE.DirectionalLight(0xfff6ea, kind === "feature" ? 2.4 : 3.4);
    sun.position.set(-3, 7, kind === "feature" ? 6 : -8);
    sun.target.position.set(0.4, 0, 1.2);
    scene.add(sun, sun.target);
  }

  // opening corners, a little inside the reveal where the frame sits
  const zc = kind === "feature" ? 0.03 : kind === "bathroom" ? -0.02 : -0.07;
  const corners = [[ox0, oy1], [ox1, oy1], [ox1, oy0], [ox0, oy0]].map(([x, y]) => {
    const v = new THREE.Vector3(x, y, zc).project(cam);
    return [(v.x + 1) / 2, (1 - v.y) / 2];
  });
  return { scene, cam, iw, ih, corners, group: g };
}

// three.js NeutralToneMapping (Khronos PBR Neutral), applied to linear RGB in place
function neutralToneMap(c) {
  const start = 0.76, desat = 0.15;
  const m = Math.min(c[0], c[1], c[2]);
  const off = m < 0.08 ? m - 6.25 * m * m : 0.04;
  c[0] -= off; c[1] -= off; c[2] -= off;
  const peak = Math.max(c[0], c[1], c[2]);
  if (peak < start) return;
  const d = 1 - start, np = 1 - (d * d) / (peak + d - start);
  const k = np / peak;
  c[0] *= k; c[1] *= k; c[2] *= k;
  const g = 1 - 1 / (desat * (peak - np) + 1);
  c[0] += (np - c[0]) * g; c[1] += (np - c[1]) * g; c[2] += (np - c[2]) * g;
}

const VIEWS = {};
async function loadViews() {
  if (VIEWS.garden) return;
  const loader = new THREE.TextureLoader();
  for (const k of ["garden", "city"]) {
    VIEWS[k] = await loader.loadAsync(`./views/${k}.jpg`);
    VIEWS[k].colorSpace = THREE.SRGBColorSpace;
  }
}

let tracer = null;
async function sampleScene(typeId, opts) {
  opts = opts || {};
  F = window.UPVCFrames;
  await loadViews();
  const built = buildScene(typeId);
  const { scene, cam, corners, group } = built;
  const iw = Math.round(built.iw * 0.75), ih = Math.round(built.ih * 0.75);
  renderer.setSize(iw, ih, false);
  renderer.shadowMap.enabled = false;
  if (!tracer) {
    tracer = new WebGLPathTracer(renderer);
    Object.assign(tracer, { renderDelay: 0, minSamples: 1, fadeDuration: 0, rasterizeScene: false, dynamicLowRes: false });
    tracer.textureSize.set(1024, 1024);
  }
  tracer.bounces = 6;
  tracer.filterGlossyFactor = 0.5;
  // "light" mode: smaller GPU chunks and a pause after each one, so the computer stays usable
  const light = !!opts.light;
  tracer.tiles.set(light ? 4 : 2, light ? 4 : 2);
  tracer.setScene(scene, cam);
  const target = opts.samples || 600;
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  let guard = 0;
  while (tracer.samples < target && guard++ < target * 20) {
    tracer.renderSample();
    if (light) await new Promise((r) => setTimeout(r, 30));
    else if (guard % 4 === 0) await frame();
  }
  // Read the path tracer's linear HDR result straight from its float target (optionally through
  // its edge-aware denoiser) and tone-map it here: reading the canvas back proved unreliable.
  let src = tracer.target;
  if (opts.denoise !== false) {
    const rt = new THREE.WebGLRenderTarget(src.width, src.height, { type: THREE.FloatType });
    const dm = new DenoiseMaterial({ map: src.texture, blending: THREE.NoBlending });
    dm.toneMapped = false;
    dm.uniforms.sigma.value = opts.sigma || 4;
    dm.uniforms.kSigma.value = 1;
    dm.uniforms.threshold.value = opts.threshold || 0.05;
    const dq = new FullScreenQuad(dm);
    renderer.setRenderTarget(rt);
    dq.render(renderer);
    renderer.setRenderTarget(null);
    dq.dispose(); dm.dispose();
    src = rt;
  }
  const tw = src.width, th = src.height, buf = new Float32Array(tw * th * 4);
  renderer.readRenderTargetPixels(src, 0, 0, tw, th, buf);
  if (src !== tracer.target) src.dispose();
  if (renderer.getContext().isContextLost()) throw new Error("WebGL context lost while path tracing " + typeId);
  const exposure = opts.exposure || 1.3;
  const out = document.createElement("canvas");
  out.width = tw; out.height = th;
  const x = out.getContext("2d", { willReadFrequently: true });
  const imgOut = x.createImageData(tw, th), o = imgOut.data;
  const srgb = (v) => { v = Math.min(1, Math.max(0, v)); return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)); };
  const c = [0, 0, 0];
  for (let yy = 0; yy < th; yy++) {
    for (let xx = 0; xx < tw; xx++) {
      const i = ((th - 1 - yy) * tw + xx) * 4, j = (yy * tw + xx) * 4; // GL rows are bottom-up
      c[0] = buf[i] * exposure; c[1] = buf[i + 1] * exposure; c[2] = buf[i + 2] * exposure;
      neutralToneMap(c);
      o[j] = srgb(c[0]); o[j + 1] = srgb(c[1]); o[j + 2] = srgb(c[2]); o[j + 3] = 255;
    }
  }
  x.putImageData(imgOut, 0, 0);
  // photographic finish: gentle vignette + fine grain
  const vg = x.createRadialGradient(tw / 2, th / 2, Math.min(tw, th) * 0.35, tw / 2, th / 2, Math.hypot(tw, th) * 0.6);
  vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,0.18)");
  x.fillStyle = vg; x.fillRect(0, 0, tw, th);
  const img = x.getImageData(0, 0, tw, th), d = img.data, r = seeded(99);
  for (let i = 0; i < d.length; i += 4) { const n = (r() - 0.5) * 6; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  x.putImageData(img, 0, 0);
  group.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  renderer.shadowMap.enabled = true;
  return { canvas: out, corners, samples: tracer.samples };
}

canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); console.warn("UPVC3D: WebGL context lost"); });
window.UPVC3D = { render, sampleScene, renderer, buildScene, isLost: () => renderer.getContext().isContextLost() };
document.dispatchEvent(new Event("upvc:3d"));
