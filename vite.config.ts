import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

/**
 * lucide-animated ships ~440 icons in one ESM file with no `sideEffects` flag. Each icon ends with a
 * `Icon.displayName = '…'` statement, which the bundler must keep, so every icon (and its motion
 * variants) lands in the main bundle even though only a few dozen are used. Dropping those statements
 * and marking the `forwardRef` calls pure lets unused icons tree-shake away.
 */
function treeShakeLucideAnimated(): Plugin {
  return {
    name: 'cloudbreak:tree-shake-lucide-animated',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!/node_modules[\\/]lucide-animated[\\/]dist[\\/]index\.js$/.test(id)) return null;
      return {
        code: code
          .replace(/^(\w+)\.displayName = "[^"\n]*";$/gm, '')
          .replace(/= forwardRef(\d*)\(/g, '= /* @__PURE__ */ forwardRef$1('),
        map: null,
      };
    },
  };
}

/** WKWebView and every current browser read woff2, so skip the duplicate woff fallbacks in the bundle. */
function fontsourceWoff2Only(): Plugin {
  return {
    name: 'cloudbreak:fontsource-woff2-only',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (!/node_modules[\\/]@fontsource[\\/].*\.css$/.test(id.split('?')[0])) return null;
      return {code: code.replace(/,\s*url\([^)]*\.woff\)\s*format\('woff'\)/g, ''), map: null};
    },
  };
}

export default defineConfig({
  plugins: [treeShakeLucideAnimated(), fontsourceWoff2Only(), react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30},
            {name: 'vendor-motion', test: /node_modules[\\/](motion|framer-motion|motion-dom|motion-utils|lucide-animated)[\\/]/, priority: 20},
            {name: 'vendor-tauri', test: /node_modules[\\/]@tauri-apps[\\/]/, priority: 20},
            {name: 'vendor-xterm', test: /node_modules[\\/]@xterm[\\/]/, priority: 20},
          ],
        },
      },
    },
  },
  // Tauri loads the dev server at this fixed port (see src-tauri/tauri.conf.json).
  server: {
    port: 3000,
    strictPort: true,
  },
});
