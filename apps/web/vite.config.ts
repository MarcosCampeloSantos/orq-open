import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3100",
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Bundle organizado: three e @react-three ficam em chunks separados
        // (carregados só quando a aba Escritório 3D é montada).
        manualChunks(id) {
          if (/node_modules[\\/]three[\\/]/.test(id)) return "three";
          if (/node_modules[\\/]@react-three[\\/]/.test(id)) return "react-three";
        },
      },
    },
  },
});
