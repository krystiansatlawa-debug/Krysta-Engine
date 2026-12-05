import react from "@vitejs/plugin-react";
import {
  defineConfig,
  externalizeDepsPlugin,
  loadEnv,
  swcPlugin,
} from "electron-vite";
import JavaScriptObfuscator from "javascript-obfuscator";
import { randomInt } from "node:crypto";
import { resolve } from "path";
import { transformWithEsbuild, type Plugin } from "vite";
import svgr from "vite-plugin-svgr";
import { contentSecurityPolicy } from "./src/big-picture/vite-content-security-policy";
import { scopeBigPictureCss } from "./src/big-picture/vite-scope-big-picture-css";

const mangleIdentifiers = (): Plugin => ({
  name: "hydra:mangle-identifiers",
  apply: "build",
  renderChunk: async (code, chunk) => {
    const result = await transformWithEsbuild(code, chunk.fileName, {
      loader: "js",
      format: "esm",
      charset: "ascii",
      minify: true,
    });

    return { code: result.code, map: null };
  },
});

const buildSeed = randomInt(2 ** 31);

const obfuscate = (): Plugin => ({
  name: "hydra:obfuscate",
  apply: "build",
  async generateBundle(_options, bundle) {
    for (const file of Object.values(bundle)) {
      if (file.type !== "chunk") continue;

      const options = {
        target: "node",
        seed: buildSeed,
        compact: true,
        simplify: true,
        identifierNamesGenerator: "mangled",
        renameGlobals: false,
        stringArray: true,
        stringArrayThreshold: 0.8,
        stringArrayEncoding: ["base64"],
        stringArrayRotate: true,
        stringArrayShuffle: true,
        stringArrayIndexShift: true,
        splitStrings: false,
        numbersToExpressions: false,
        controlFlowFlattening: false,
        deadCodeInjection: false,
        selfDefending: false,
        debugProtection: false,
        disableConsoleOutput: false,
        sourceMap: false,
      } as const;
      // Validate the generated JavaScript first. A parser incompatibility in
      // the optional obfuscation pass must not mask invalid bundle syntax.
      const normalized = await transformWithEsbuild(file.code, file.fileName, {
        loader: "js",
        charset: "ascii",
        minify: false,
      });
      try {
        const obfuscated = JavaScriptObfuscator.obfuscate(normalized.code, {
          ...options,
          stringArrayEncoding: ["base64"],
        }).getObfuscatedCode();
        await transformWithEsbuild(obfuscated, file.fileName, { loader: "js" });
        file.code = obfuscated;
      } catch {
        // Obfuscation is not a security boundary. Keep the already minified,
        // syntax-validated Rollup output if the third-party parser rejects it.
        this.warn(`Obfuscation unavailable for ${file.fileName}; retaining validated minified JavaScript.`);
      }
    }
  },
});

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode);
  const csp = contentSecurityPolicy(env.RENDERER_VITE_EXTERNAL_RESOURCES_URL);

  const isProduction = mode === "production";
  const minify = isProduction ? "esbuild" : false;
  const sourcemap = !isProduction;

  return {
    main: {
      build: {
        minify,
        sourcemap,
      },
      resolve: {
        alias: {
          "@main": resolve("src/main"),
          "@locales": resolve("src/locales"),
          "@resources": resolve("resources"),
          "@shared": resolve("src/shared"),
        },
      },
      plugins: [
        externalizeDepsPlugin(),
        swcPlugin(),
        ...(isProduction ? [mangleIdentifiers(), obfuscate()] : []),
      ],
    },
    preload: {
      build: {
        minify,
      },
      plugins: [
        externalizeDepsPlugin(),
        ...(isProduction ? [obfuscate()] : []),
      ],
    },
    bigPicture: {
      root: "src/big-picture",
      build: {
        outDir: "out/big-picture",
        rollupOptions: {
          input: resolve("src/big-picture/index.html"),
        },
      },
      css: {
        postcss: {
          plugins: [scopeBigPictureCss()],
        },
      },
      resolve: {
        alias: {
          "@renderer": resolve("src/renderer/src"),
          "@locales": resolve("src/locales"),
          "@shared": resolve("src/shared"),
        },
      },
      plugins: [svgr(), react(), csp],
    },
    renderer: {
      build: {
        minify,
        sourcemap,
      },
      esbuild: {
        keepNames: !isProduction,
      },
      css: {
        postcss: {
          plugins: [scopeBigPictureCss()],
        },
        preprocessorOptions: {
          scss: {
            api: "modern",
          },
        },
      },
      resolve: {
        alias: {
          "@renderer": resolve("src/renderer/src"),
          "@locales": resolve("src/locales"),
          "@shared": resolve("src/shared"),
        },
      },
      plugins: [svgr(), react(), csp],
    },
  };
});
