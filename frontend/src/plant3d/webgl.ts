/**
 * Detect whether a usable WebGL rendering context can be acquired in this browser.
 * Releases any temporary test context immediately to avoid leaking WebGL slots.
 */
export function isWebGLAvailable(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    if (!gl) {
      return false;
    }
    const loseExt = (
      gl as WebGLRenderingContext | WebGL2RenderingContext
    ).getExtension("WEBGL_lose_context");
    if (loseExt) {
      loseExt.loseContext();
    }
    return true;
  } catch {
    return false;
  }
}

let cachedSoftwareWebGL: boolean | null = null;

/**
 * Detect whether active WebGL uses a CPU software rasterizer (e.g. SwiftShader,
 * llvmpipe, Microsoft Basic Render) so heavy 4x MSAA can be skipped to maintain
 * smooth frame rates. Caches result after first check.
 */
export function isSoftwareWebGL(): boolean {
  if (cachedSoftwareWebGL !== null) {
    return cachedSoftwareWebGL;
  }
  if (typeof document === "undefined") {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    if (!gl) {
      cachedSoftwareWebGL = false;
      return false;
    }
    const ctx = gl as WebGLRenderingContext | WebGL2RenderingContext;
    const dbg = ctx.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(
      dbg
        ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL)
        : ctx.getParameter(ctx.RENDERER)
    );
    const loseExt = ctx.getExtension("WEBGL_lose_context");
    if (loseExt) {
      loseExt.loseContext();
    }
    cachedSoftwareWebGL =
      /swiftshader|llvmpipe|softpipe|software|microsoft basic render/i.test(
        renderer
      );
    return cachedSoftwareWebGL;
  } catch {
    cachedSoftwareWebGL = false;
    return false;
  }
}

/**
 * Return true when `?no3d` disables/hides the optional 3D cockpit view.
 */
export function isNo3dRequested(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const params = new URLSearchParams(window.location.search);
  if (!params.has("no3d")) {
    return false;
  }
  const raw = params.get("no3d")?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}
