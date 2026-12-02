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
