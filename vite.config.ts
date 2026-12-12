import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import type { Plugin } from "vite";

const host = process.env.TAURI_DEV_HOST;

/** The app's own files in public/ can never add up to more than this; anything bigger is show media that slipped in. */
const PUBLIC_LIMIT_MB = 200;

/**
 * The app never carries a show. Vite would copy every file under public/ into the build, including show media
 * left there (git-ignored folders like public/media/scenes, untracked drafts), and Tauri bakes the build into the
 * app. So a build copies only the files git tracks under public/ (the app's own: demo show, announcements, sound
 * library), refuses to build where git cannot say which those are, and refuses if they add up to more than
 * PUBLIC_LIMIT_MB. Shows reach a computer by show package or cloud sync, never inside the app.
 */
function trackedPublicOnly(): Plugin {
  const root = import.meta.dirname;
  return {
    name: "tracked-public-only",
    apply: "build",
    writeBundle(options) {
      let files: string[];
      try {
        files = execFileSync("git", ["ls-files", "-z", "--", "public"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
      } catch (e) {
        throw new Error(`Build stopped: git cannot list the app's own files in public/ (${(e as Error).message}). Build from a git checkout, so show media left in public/ never ends up in the app.`);
      }
      const out = options.dir ?? path.join(root, "dist");
      let bytes = 0;
      for (const f of files) {
        const from = path.join(root, f);
        let size: number;
        try {
          size = statSync(from).size;
        } catch {
          continue; // tracked but deleted in this checkout
        }
        bytes += size;
        const to = path.join(out, path.relative("public", f));
        mkdirSync(path.dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
      const mb = bytes / 1e6;
      if (mb > PUBLIC_LIMIT_MB) throw new Error(`Build stopped: git tracks ${mb.toFixed(0)} MB under public/ (limit ${PUBLIC_LIMIT_MB} MB). Show media must not be committed or built into the app; move it to the show's workspace folder.`);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), trackedPublicOnly()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  clearScreen: false,
  server: {
    port: 1430,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1431 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    // public/ is copied by trackedPublicOnly: only the files git tracks, never show media left in the folder.
    copyPublicDir: false,
    target: "es2022",
    rollupOptions: {
      input: {
        main: path.resolve(import.meta.dirname, "index.html"),
        output: path.resolve(import.meta.dirname, "output.html"),
      },
    },
    chunkSizeWarningLimit: 3000,
  },
});
