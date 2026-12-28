import react from "@vitejs/plugin-react";
import svgr from "vite-plugin-svgr";
import { defineConfig, loadEnv } from "vite";
import { resolve } from "node:path";
import { contentSecurityPolicy } from "./src/big-picture/vite-content-security-policy";
import { scopeBigPictureCss } from "./src/big-picture/vite-scope-big-picture-css";
import { adaptPreload } from "./scripts/tauri-adapt-preload.mjs";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    root: resolve("src/renderer"),
    base: "./",
    envPrefix: ["VITE_", "RENDERER_VITE_"],
    server: { host: "127.0.0.1", port: 1420, strictPort: true },
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer/src"),
        "@locales": resolve("src/locales"),
        "@shared": resolve("src/shared"),
        "@resources": resolve("resources"),
        "@types": resolve("src/types/index.ts"),
        "electron-log/renderer": resolve("src/renderer/src/tauri/logger.ts"),
      },
    },
    build: { outDir: resolve("out/tauri-renderer"), emptyOutDir: true, target: "esnext" },
    css: {
      postcss: { plugins: [scopeBigPictureCss()] },
      preprocessorOptions: { scss: { api: "modern" } },
    },
    plugins: [{
      name: "krysta-tauri-preload",
      enforce: "pre",
      transform(code, id) {
        if (id.split("?")[0].replaceAll("\\", "/").endsWith("/src/preload/index.ts")) {
          return { code: adaptPreload(code), map: null };
        }
      },
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          if (!html.includes('/src/main.tsx')) throw new Error("Renderer entry changed");
          return html.replace('/src/main.tsx', '/src/tauri/bootstrap.ts').replace(
            '<div id="root"></div>',
            '<div id="root"></div><section id="krysta-startup" style="position:fixed;inset:0;z-index:2147483647;background:#17191d;color:#e5e7eb;padding:48px;font:16px system-ui"><h1>Krysta 1.0.77</h1><p id="krysta-startup-message">Uruchamianie interfejsu. Jeżeli ten ekran się nie zmieni, uruchom ponownie aplikację.</p></section>'
          );
        },
      },
    }, svgr(), react(), contentSecurityPolicy(env.RENDERER_VITE_EXTERNAL_RESOURCES_URL)],
  };
});
