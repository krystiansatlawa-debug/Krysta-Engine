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

// Electron-vite 4's text-based ESM shim insertion can cut a large bundle
// inside a string literal. Replace its renderChunk hook, not the CJS runtime
// itself. Prefixing the complete shim never searches or slices generated JS.
const safeEsmShim = (): Plugin => ({
  name: "krysta:safe-esm-shim",
  enforce: "post",
  configResolved(config) {
    const shim = config.plugins.find(plugin => plugin.name === "vite:esm-shim");
    if (!shim || !shim.renderChunk) return;
    shim.renderChunk = (code, _chunk, output) => {
      if (output.format !== "es") return null;
      const prefix = [
        "// -- Krysta CommonJS compatibility shim --",
        'import { createRequire as __krystaCreateRequire } from "node:module";',
        'import { fileURLToPath as __krystaFileURLToPath } from "node:url";',
        'import { dirname as __krystaDirname } from "node:path";',
        "const __filename = __krystaFileURLToPath(import.meta.url);",
        "const __dirname = __krystaDirname(__filename);",
        "const require = __krystaCreateRequire(import.meta.url);",
        "",
      ].join("\n");
      return { code: prefix + code, map: null };
    };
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
        compact: false,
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
        minifyWhitespace: false,
        minifyIdentifiers: false,
        minifySyntax: false,
      });
      try {
        const obfuscated = JavaScriptObfuscator.obfuscate(normalized.code, {
          ...options,
          stringArrayEncoding: ["base64"],
        }).getObfuscatedCode();
        await transformWithEsbuild(obfuscated, file.fileName, { loader: "js" });
        file.code = obfuscated;
      } catch {
        // Preserve the syntax-validated, non-compacted bundle on parser failure.
        file.code = normalized.code;
        this.warn(`Obfuscation unavailable for ${file.fileName}; retaining validated JavaScript.`);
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
        // Avoid overlapping Vite and custom minifiers on the large main bundle.
        // Keep ordinary line boundaries before the final obfuscation pass.
        minify: false,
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
        safeEsmShim(),
        ...(isProduction ? [obfuscate()] : []),
      ],
    },
    preload: {
      build: {
        minify: false,
      },
      plugins: [
        externalizeDepsPlugin(),
        safeEsmShim(),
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
