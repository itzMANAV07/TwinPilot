import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    include: [
      "three",
      "three/examples/jsm/utils/BufferGeometryUtils.js",
      "three-stdlib",
      "@react-three/fiber",
      "@react-three/drei",
    ],
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
