import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const webDir = dirname(fileURLToPath(import.meta.url));

/**
 * Adds SHA-256 CSP hashes ONLY during `vite dev` (`apply: "serve"`) for inline
 * module scripts injected by Vite / @vitejs/plugin-react (React Refresh preamble).
 * Production builds (`vite build`) keep the strict `script-src 'self'` policy untouched.
 */
function devCspInlineScriptHashPlugin(): Plugin {
  return {
    name: "akilli-sayac-dev-csp-hash",
    apply: "serve",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const hashes: string[] = [];
        const inlineScriptPattern = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
        for (const match of html.matchAll(inlineScriptPattern)) {
          const body = match[1];
          if (body && body.length > 0) {
            const digest = createHash("sha256").update(body, "utf8").digest("base64");
            hashes.push(`'sha256-${digest}'`);
          }
        }
        if (hashes.length === 0) return html;
        return html.replace(/script-src 'self'/g, `script-src 'self' ${hashes.join(" ")}`);
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), devCspInlineScriptHashPlugin()],
  resolve: {
    alias: {
      "@akilli-sayac/contracts/tariff-soc": resolve(
        webDir,
        "../../packages/contracts/src/tariff-soc.ts",
      ),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
  },
});
