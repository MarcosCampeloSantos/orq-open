import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Alvo do proxy da API: configurável por env para permitir rodar stacks em
// paralelo (ex.: clone de trabalho com PORT=3200 + VITE_API_TARGET apontando
// pra ele). Default: a API local na 3100.
const apiTarget = process.env.VITE_API_TARGET ?? "http://127.0.0.1:3100";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/api": {
        target: apiTarget,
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
