/**
 * Vite config for the web-mode browser bundle.
 *
 * Builds `src/web/index.html` + `src/web/bootstrap.ts` (which installs
 * the HTTP `window.api` Proxy and dynamic-imports the renderer entry).
 * Output: `out/web/public/`. Served by Fastify static + SPA fallback.
 *
 * The desktop renderer build lives in `electron.vite.config.ts` under
 * the `renderer:` key. This is its web sibling — same renderer source
 * tree, different transport, different entry HTML.
 */
import { resolve } from 'node:path'

import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import vuetify from 'vite-plugin-vuetify'

import pkg from './package.json'
import { pdbeMolstarCycle } from './scripts/web/pdbe-molstar-cycle'
import { precompressDirectory } from './scripts/web/precompress-assets.mjs'

function normalizeBase(value: string | undefined): string {
  const raw = value?.trim()
  if (raw === undefined || raw === '') return '/varlens/'
  if (raw === '/') return '/'
  const withLeading = raw.startsWith('/') ? raw : '/' + raw
  return withLeading.endsWith('/') ? withLeading : withLeading + '/'
}

function precompressWebAssets(): Plugin {
  const outDir = resolve(__dirname, 'out/web/public')
  return {
    name: 'web-renderer:precompress-assets',
    apply: 'build',
    // closeBundle runs after Vite copies publicDir (src/renderer/public) into
    // out/web/public, so the brand icons/manifest/licences get .br/.gz siblings too.
    closeBundle() {
      const summary = precompressDirectory(outDir)
      this.info(
        `precompressed ${summary.files} files: ${summary.rawBytes} B raw -> ` +
          `${summary.brotliBytes} B br / ${summary.gzipBytes} B gzip`
      )
    }
  }
}

export default defineConfig({
  root: resolve(__dirname, 'src/web'),
  // Reverse proxies may mount the app under a path prefix such as /varlens.
  // The browser still loads index.html from that prefix, so asset URLs and
  // API calls must include it. This build-time value must match the server's
  // runtime APP_PATH_PREFIX. Local web-dev overrides both values to `/`.
  base: normalizeBase(process.env.VARLENS_WEB_BASE),
  // Share the desktop renderer's static public assets (favicons, manifest, OFL licences).
  publicDir: resolve(__dirname, 'src/renderer/public'),
  resolve: {
    // vuedraggable ships a UMD build that `require('vue')`s; through CJS
    // interop that resolves to Vue's full build and drags @vue/compiler-core
    // into the bundle. Pin bare `vue` to the runtime-only ESM build (templates
    // are precompiled by plugin-vue). Keep in sync with electron.vite.config.ts.
    alias: [
      { find: '@renderer', replacement: resolve(__dirname, 'src/renderer/src') },
      { find: /^vue$/, replacement: 'vue/dist/vue.runtime.esm-bundler.js' }
    ],
    dedupe: ['vue']
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version)
  },
  plugins: [vue(), vuetify({ autoImport: true }), pdbeMolstarCycle(), precompressWebAssets()],
  build: {
    target: 'es2022',
    outDir: resolve(__dirname, 'out/web/public'),
    emptyOutDir: true,
    sourcemap: process.env.VARLENS_WEB_SOURCEMAP === '1',
    assetsInlineLimit: 8192,
    rollupOptions: {
      input: resolve(__dirname, 'src/web/index.html'),
      output: {
        manualChunks: {
          vuetify: ['vuetify']
        }
      }
    }
  },
  server: {
    port: 5200,
    strictPort: false,
    proxy: {
      '/api': 'http://localhost:8787',
      '/healthz': 'http://localhost:8787'
    }
  }
})
