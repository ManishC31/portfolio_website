/*
 * Renders the looping background video behind the home page hero.
 *
 *   node scripts/generate-hero-video.mjs [--variant=silk|topo] [--seconds=16]
 *   (npm run hero-video)
 *
 * The clip is not stock footage. It is a small fragment shader, drawn frame by
 * frame in the Chromium that @playwright/test already installs and encoded
 * with ffmpeg. Doing it this way buys three things a downloaded clip would not:
 *
 *   - It loops with no seam. Every time-dependent term in the shader is an
 *     integer multiple of one loop angle, so the frame after the last is
 *     mathematically the first one again.
 *   - It is drawn in the site's own greys, from pure white down to about
 *     #e0e0e0, so it sits on the white page without a visible edge.
 *   - No licence to track, and it can be re-rendered when the look changes.
 *
 * Outputs, all in public/hero/ (committed; this is not part of `npm run build`):
 *
 *   hero-<variant>.webm   VP9, what Chrome, Firefox and Edge play
 *   hero-<variant>.mp4    H.264, for Safari and as the universal fallback
 *   hero-<variant>.webp   frame 0, used as the <video> poster. Because it is
 *                         the exact first frame, the switch from poster to
 *                         playing video is invisible.
 *
 * Variants:
 *   silk  soft folds of white fabric under a light from the upper left
 *   topo  slowly shifting contour lines, like a topographic map
 *
 * Needs ffmpeg on PATH with libvpx-vp9 and libx264 (`brew install ffmpeg`).
 */

import { mkdtemp, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(root, "public", "hero");

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .map((arg) => arg.replace(/^--/, "").split("="))
    .map(([key, value]) => [key, value ?? "true"]),
);

const VARIANTS = { silk: 0, topo: 1 };
const variant = args.variant ?? "silk";
if (!(variant in VARIANTS)) {
  throw new Error(`Unknown variant "${variant}". Use one of: ${Object.keys(VARIANTS).join(", ")}`);
}

/*
 * 1600x900 at 24fps. The hero is never wider than the viewport and the
 * picture is soft by design, so 1080p would only add bytes; object-fit: cover
 * upscales it imperceptibly on large screens.
 */
const WIDTH = Number(args.width ?? 1600);
const HEIGHT = Number(args.height ?? 900);
const FPS = 24;
const SECONDS = Number(args.seconds ?? 16);
const FRAMES = Math.round(FPS * SECONDS);

const FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform vec2 uRes;
uniform float uPhase;  // 0..1 over one loop
uniform int uVariant;  // 0 silk, 1 topo

out vec4 outColor;

const float TAU = 6.28318530718;

/*
 * A domain-warped wave. The loop angle a enters only as sin(... + a) and
 * cos(... - a), so field(uv, a) == field(uv, a + TAU): the loop is exact.
 */
float field(vec2 uv, float a) {
  vec2 p = uv;
  for (int i = 1; i < 6; i++) {
    float fi = float(i);
    p.x += 0.55 / fi * sin(fi * 1.15 * p.y + a + fi * 1.9);
    p.y += 0.45 / fi * cos(fi * 0.95 * p.x - a + fi * 0.7);
  }
  return sin(p.x * 1.3 + p.y * 0.6);
}

// Tiny ordered dither so the 8-bit encode does not band the long gradients.
float dither(vec2 frag) {
  return (fract(52.9829189 * fract(dot(frag, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
}

void main() {
  float a = uPhase * TAU;
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  float grey;

  if (uVariant == 0) {
    // Silk: shade the height field as a surface lit from the upper left.
    vec2 p = uv * 2.4;
    float e = 0.004;
    float h = field(p, a);
    vec2 g = vec2(field(p + vec2(e, 0.0), a) - h, field(p + vec2(0.0, e), a) - h) / e;
    vec3 n = normalize(vec3(-g * 0.22, 1.0));
    vec3 l = normalize(vec3(-0.55, 0.65, 0.75));
    float diffuse = max(dot(n, l), 0.0);
    float sheen = pow(max(dot(reflect(-l, n), vec3(0.0, 0.0, 1.0)), 0.0), 18.0);
    float tone = clamp((diffuse - 0.55) / 0.45 + sheen * 0.35, 0.0, 1.0);
    /*
     * Floor of 0.88 (#e0e0e0). Deep enough for the folds to read; the white
     * wash HeroBackground lays over the middle is what keeps the grey hero
     * copy above 4.5:1 where it crosses them. The slight power curve leans
     * the cloth toward white so the folds read as shadow, not a grey panel.
     */
    grey = mix(0.88, 1.0, pow(tone, 0.9));
  } else {
    // Topography: contour lines of the same field, every fifth one heavier.
    vec2 p = uv * 1.6;
    float h = field(p, a) * 0.5 + 0.5;
    float levels = h * 14.0;
    float w = fwidth(levels);
    float f = abs(fract(levels - 0.5) - 0.5) / w;
    float line = 1.0 - smoothstep(0.35, 1.25, f);
    bool index = mod(floor(levels + 0.5), 5.0) < 0.5;
    grey = 1.0 - line * (index ? 0.17 : 0.10);
  }

  outColor = vec4(vec3(grey + dither(gl_FragCoord.xy)), 1.0);
}
`;

const PAGE = `<!doctype html>
<html><body style="margin:0;background:#fff">
<canvas id="c" width="${WIDTH}" height="${HEIGHT}" style="display:block"></canvas>
<script>
  const canvas = document.getElementById("c");
  const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true, antialias: false });
  if (!gl) throw new Error("WebGL2 unavailable");
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER,
    "#version 300 es\\nin vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}"));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, ${JSON.stringify(FRAGMENT)}));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.viewport(0, 0, ${WIDTH}, ${HEIGHT});
  gl.uniform2f(gl.getUniformLocation(program, "uRes"), ${WIDTH}, ${HEIGHT});
  gl.uniform1i(gl.getUniformLocation(program, "uVariant"), ${VARIANTS[variant]});
  const uPhase = gl.getUniformLocation(program, "uPhase");
  window.draw = (phase) => {
    gl.uniform1f(uPhase, phase);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.finish();
  };
</script>
</body></html>`;

const run = (cmd, cmdArgs) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}\n${err.slice(-2000)}`)),
    );
  });

const kb = async (file) => `${Math.round((await stat(file)).size / 1024)} KB`;

const frameDir = await mkdtemp(path.join(os.tmpdir(), "hero-frames-"));
const browser = await chromium.launch({
  // Headless Chromium has no GPU; SwiftShader renders the shader on the CPU.
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});

try {
  const page = await browser.newPage({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setContent(PAGE);
  if (errors.length) throw new Error(errors.join("\n"));

  await mkdir(OUT_DIR, { recursive: true });
  const base = path.join(OUT_DIR, `hero-${variant}`);

  const poster = await page.evaluate(() => {
    window.draw(0);
    return document.getElementById("c").toDataURL("image/webp", 0.86);
  });
  await writeFile(`${base}.webp`, Buffer.from(poster.split(",")[1], "base64"));

  console.log(`Rendering ${FRAMES} frames (${variant}, ${WIDTH}x${HEIGHT})...`);
  const canvas = page.locator("#c");
  for (let i = 0; i < FRAMES; i++) {
    await page.evaluate((phase) => window.draw(phase), i / FRAMES);
    await canvas.screenshot({
      path: path.join(frameDir, `f${String(i).padStart(4, "0")}.png`),
    });
    if (i % 48 === 0) process.stdout.write(`  ${i}/${FRAMES}\r`);
  }

  const input = ["-y", "-framerate", String(FPS), "-i", path.join(frameDir, "f%04d.png"), "-an"];

  /*
   * Quality is set high for the size because the picture is nearly all
   * gentle gradient, which is exactly what block encoders turn into visible
   * squares. VP9 at CRF 38 did; 24 does not, and the file stays small.
   */
  console.log("Encoding VP9...");
  await run("ffmpeg", [
    ...input,
    "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "24", "-row-mt", "1",
    "-deadline", "good", "-cpu-used", "2", "-pix_fmt", "yuv420p",
    `${base}.webm`,
  ]);

  console.log("Encoding H.264...");
  await run("ffmpeg", [
    ...input,
    "-c:v", "libx264", "-crf", "26", "-preset", "slow", "-tune", "grain",
    "-pix_fmt", "yuv420p", "-profile:v", "high", "-movflags", "+faststart",
    `${base}.mp4`,
  ]);

  console.log(
    `Done: ${base}.webm (${await kb(`${base}.webm`)}), .mp4 (${await kb(`${base}.mp4`)}), .webp (${await kb(`${base}.webp`)})`,
  );
} finally {
  await browser.close();
  await rm(frameDir, { recursive: true, force: true });
}
