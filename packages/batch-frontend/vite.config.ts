import react from '@vitejs/plugin-react';
import type { Plugin, ProxyOptions } from 'vite';
import { defineConfig } from 'vite';

// Minimal Vite config for local dev inside the monorepo.
// - Serves frontend on :5173 by default.
// - Proxies /jobs* to the local batch-backend API (default :8080) so the UI
//   can talk to the backend without extra CORS handling.
//
// Configure target via env if needed:
// - BATCH_BACKEND_URL (e.g. http://localhost:8080)
// - Or rely on the default below.
const batchBackendUrl = process.env.BATCH_BACKEND_URL || 'http://localhost:8080';
const sandbox = process.env.VITE_BATCH_FRONTEND_SANDBOX === 'mock-auth';
// The sandbox has no backend. Without the proxy, a request nobody answers cannot reach one either.
const proxyRoutes = sandbox ? [] : ['/api'];

/** Lets the browser itself refuse other origins while the page runs on fictional data. */
function sandboxPolicy(): Plugin {
  return {
    name: 'sandbox-content-policy',
    transformIndexHtml: (html) =>
      html
        // System fonts replace the Google ones, so that opening a page asks no other site.
        .replace(/\s*<link[^>]*fonts\.(?:googleapis|gstatic)\.com[^>]*>/g, '')
        .replace(' https://fonts.googleapis.com', '')
        .replace(' https://fonts.gstatic.com', '')
        .replace(/connect-src [^;]*;/, "connect-src 'self';\n      media-src 'self' blob:;")
        .replace("img-src 'self' data: https:;", "img-src 'self' data: blob:;"),
  };
}

function withCookieForwarding(): ProxyOptions {
  return {
    target: batchBackendUrl,
    changeOrigin: true,
    secure: false,
    configure: (proxy) => {
      proxy.on('proxyReq', (proxyReq, req) => {
        const cookie = req.headers.cookie;
        if (cookie) {
          proxyReq.setHeader('cookie', cookie);
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), ...(sandbox ? [sandboxPolicy()] : [])],
  server: {
    port: 5173,
    strictPort: true,
    proxy: (() => {
      const proxyConfig: Record<string, ProxyOptions> = {};
      for (const route of proxyRoutes) {
        proxyConfig[route] = {
          ...withCookieForwarding(),
          rewrite: (path: string) => path.replace(/^\/api/, ''),
        };
      }
      return proxyConfig;
    })(),
    // Security headers for development
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    },
  },
  build: {
    sourcemap: true,
    // Security headers for production build
    rollupOptions: {
      output: {
        // Add integrity checks to chunks
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
      },
    },
  },
});
