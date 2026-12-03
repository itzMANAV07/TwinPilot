/**
 * Headless Three.js + Chromium orthographic & three-quarter GLB preview renderer.
 * Uses Playwright Chromium + Three.js GLTFLoader already installed in frontend/node_modules
 * (no extra Python/Node dependencies required).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const { chromium } = await import(
  new URL("../frontend/node_modules/playwright-core/index.mjs", import.meta.url).href
);

const BUILD_MODELS_DIR = path.join(REPO_ROOT, "build", "models");
const DOCS_MODELS_DIR = path.join(REPO_ROOT, "docs", "models");
const THREE_ROOT = path.join(REPO_ROOT, "frontend", "node_modules", "three");

const ASSETS = [
  { asset: "CNC1", file: "cnc1.glb" },
  { asset: "PRS1", file: "prs1.glb" },
  { asset: "CNV1", file: "cnv1.glb" },
  { asset: "CHL1", file: "chl1.glb" },
];

function buildViewerHtml() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body {
    margin: 0;
    background: #f3f6f9;
    font-family: system-ui, -apple-system, Segoe UI, sans-serif;
    color: #2c3e50;
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 24px;
    padding: 20px 28px 28px;
    width: 1024px;
    box-sizing: border-box;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .label {
    font-size: 15px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: #334155;
  }
  .viewport {
    width: 472px;
    height: 360px;
    background: linear-gradient(180deg, #e7eef5 0%, #f4f7fa 100%);
    border-radius: 4px;
    overflow: hidden;
  }
  img.panel-img {
    width: 100%;
    height: 100%;
    display: block;
  }
</style>
</head>
<body>
  <div class="grid" id="grid">
    <div class="card"><div class="label">FRONT</div><div class="viewport"><img class="panel-img" id="img-front" /></div></div>
    <div class="card"><div class="label">BACK</div><div class="viewport"><img class="panel-img" id="img-back" /></div></div>
    <div class="card"><div class="label">LEFT</div><div class="viewport"><img class="panel-img" id="img-left" /></div></div>
    <div class="card"><div class="label">THREE-QUARTER</div><div class="viewport"><img class="panel-img" id="img-3q" /></div></div>
  </div>
  <script type="importmap">
    {
      "imports": {
        "three": "http://local.preview/three/build/three.module.js",
        "three/addons/": "http://local.preview/three/examples/jsm/"
      }
    }
  </script>
  <script type="module">
    import * as THREE from "three";
    import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

    window.renderGlbSheet = async (glbUrl) => {
      const width = 472;
      const height = 360;
      const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
      renderer.setSize(width, height);
      renderer.setPixelRatio(1);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.15;

      const scene = new THREE.Scene();
      const hemi = new THREE.HemisphereLight(0xf1f5f9, 0x334155, 1.35);
      scene.add(hemi);

      const key = new THREE.DirectionalLight(0xffffff, 2.2);
      key.position.set(6, 10, 8);
      scene.add(key);

      const fill = new THREE.DirectionalLight(0xdbeafe, 1.0);
      fill.position.set(-7, 5, -6);
      scene.add(fill);

      const rim = new THREE.DirectionalLight(0xe2e8f0, 0.9);
      rim.position.set(0, 6, -10);
      scene.add(rim);

      const loader = new GLTFLoader();
      const gltf = await loader.loadAsync(glbUrl);
      scene.add(gltf.scene);

      const box = new THREE.Box3().setFromObject(gltf.scene);
      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      box.getCenter(center);
      box.getSize(size);

      const maxDim = Math.max(size.x, size.y, size.z);
      const halfH = maxDim * 0.72;
      const aspect = width / height;
      const cam = new THREE.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.01, 100);

      const dist = maxDim * 4.0;
      const views = [
        ["img-front", [center.x, center.y, center.z + dist]],
        ["img-back", [center.x, center.y, center.z - dist]],
        ["img-left", [center.x + dist, center.y, center.z]],
        ["img-3q", [center.x + dist * 0.72, center.y + dist * 0.52, center.z + dist * 0.76]],
      ];

      for (const [id, pos] of views) {
        cam.position.set(pos[0], pos[1], pos[2]);
        cam.lookAt(center);
        cam.updateProjectionMatrix();
        renderer.render(scene, cam);
        document.getElementById(id).src = renderer.domElement.toDataURL("image/png");
      }

      renderer.dispose();
    };
  </script>
</body>
</html>`;
}

async function main() {
  fs.mkdirSync(DOCS_MODELS_DIR, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 830 } });
    const html = buildViewerHtml();

    await page.route("http://local.preview/**", async (route) => {
      const url = route.request().url();
      const relPath = url.replace("http://local.preview/", "");
      if (relPath === "viewer.html") {
        await route.fulfill({ status: 200, contentType: "text/html", body: html });
        return;
      }
      if (relPath.startsWith("three/")) {
        const filePath = path.join(THREE_ROOT, relPath.slice("three/".length));
        if (fs.existsSync(filePath)) {
          await route.fulfill({
            status: 200,
            contentType: "application/javascript",
            body: fs.readFileSync(filePath),
          });
          return;
        }
      }
      if (relPath.startsWith("models/")) {
        const filePath = path.join(BUILD_MODELS_DIR, relPath.slice("models/".length));
        if (fs.existsSync(filePath)) {
          await route.fulfill({
            status: 200,
            contentType: "model/gltf-binary",
            body: fs.readFileSync(filePath),
          });
          return;
        }
      }
      await route.fulfill({ status: 404, body: "Not found" });
    });

    for (const item of ASSETS) {
      await page.goto("http://local.preview/viewer.html", { waitUntil: "domcontentloaded" });
      await page.evaluate(
        (glbUrl) => window.renderGlbSheet(glbUrl),
        `http://local.preview/models/${item.file}`
      );
      const outPath = path.join(DOCS_MODELS_DIR, `${item.asset}_preview.png`);
      await page.locator("#grid").screenshot({ path: outPath });
      console.log(`Rendered preview: ${outPath} (${fs.statSync(outPath).size} bytes)`);
    }
  } finally {
    await browser.close();
  }
}

await main();
