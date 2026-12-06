// Builds the homepage "Try at Home" before/after images from the rendered rooms, frames and glass
// masks (same compositing as the visualizer). Run after render.mjs:  node teaser.mjs
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const OUT = path.join(ROOT, "assets/img/viz/teaser");
// product -> frame finishes offered on the homepage
export const TEASER = {
  "casement-window": ["white", "anthracite", "black", "golden-oak", "walnut"],
  "sliding-door": ["white", "anthracite", "black", "golden-oak", "walnut"],
  shower: ["silver", "black", "champagne"],
  partition: ["black", "white", "anthracite", "silver"],
};
const WIDTH = 760;

fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "teaser-"));
const MIME = { ".html": "text/html", ".js": "text/javascript", ".webp": "image/webp" };
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" });
const page = await browser.newPage();
await page.route("**/*", (r) => {
  const u = new URL(r.request().url());
  const f = path.join(ROOT, decodeURIComponent(u.pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return r.fulfill({ status: 200, body: "<!doctype html><title>t</title>", headers: { "content-type": "text/html" } });
  r.fulfill({ status: 200, body: fs.readFileSync(f), headers: { "content-type": MIME[path.extname(f)] || "application/octet-stream" } });
});
await page.goto("http://local.test/blank");
await page.addScriptTag({ url: "/assets/js/viz-rooms.js" });

const jobs = [];
for (const [t, fins] of Object.entries(TEASER)) { jobs.push([t, null]); for (const f of fins) jobs.push([t, f]); }
for (const [t, f] of jobs) {
  const data = await page.evaluate(async ([t, f, W]) => {
    const load = (u) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u; });
    const room = await load(`/assets/img/viz/rooms/${t}.webp`);
    const H = Math.round((W * room.naturalHeight) / room.naturalWidth);
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const x = c.getContext("2d");
    x.drawImage(room, 0, 0, W, H);
    if (f) {
      const [frame, mask] = await Promise.all([load(`/assets/img/viz/frames/${t}-${f}.webp`), load(`/assets/img/viz/glass/${t}.webp`)]);
      const q = window.UPVC_VIZ.rooms[t], xs = q.map((v) => v[0] * W), ys = q.map((v) => v[1] * H);
      const rx = Math.min(...xs), ry = Math.min(...ys), rw = Math.max(...xs) - rx, rh = Math.max(...ys) - ry;
      const layer = (paint) => {
        const g = document.createElement("canvas"); g.width = frame.naturalWidth; g.height = frame.naturalHeight;
        const gx = g.getContext("2d"); gx.drawImage(mask, 0, 0); gx.globalCompositeOperation = "source-in"; paint(gx, g.width, g.height);
        x.drawImage(g, rx, ry, rw, rh);
      };
      layer((gx, w, h) => { gx.fillStyle = "rgba(200,226,238,0.13)"; gx.fillRect(0, 0, w, h); });
      layer((gx, w, h) => {
        const d = gx.createLinearGradient(0, 0, w, h);
        [[0, 0], [0.26, 0], [0.31, 0.28], [0.38, 0.08], [0.43, 0], [0.47, 0.15], [0.5, 0], [1, 0]].forEach(([o, a]) => d.addColorStop(o, `rgba(255,255,255,${a})`));
        gx.fillStyle = d; gx.fillRect(0, 0, w, h);
      });
      x.drawImage(frame, rx, ry, rw, rh);
    }
    return c.toDataURL("image/png");
  }, [t, f, WIDTH]);
  const name = `${t}-${f || "empty"}`, png = path.join(TMP, name + ".png"), dest = path.join(OUT, name + ".webp");
  fs.writeFileSync(png, Buffer.from(data.split(",")[1], "base64"));
  execFileSync("cwebp", ["-quiet", "-q", "78", "-m", "6", png, "-o", dest]);
  console.log("teaser", name, (fs.statSync(dest).size / 1024).toFixed(0) + " KB");
}
await browser.close();
fs.rmSync(TMP, { recursive: true, force: true });
