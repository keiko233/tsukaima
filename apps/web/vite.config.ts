import "./scripts/local-inlang-plugins.ts";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const serverTarget =
	process.env.TSUKAIMA_SERVER_URL ??
	`http://127.0.0.1:${process.env.TSUKAIMA_SERVER_PORT ?? "7420"}`;

/**
 * Strip legacy `.woff` assets emitted by `@fontsource/*` packages so production bundles ship
 * WOFF2-only fonts (supported by all modern evergreen browsers, saving ~8.8 MiB and 294 files).
 */
function woff2OnlyPlugin(): Plugin {
	return {
		enforce: "post",
		generateBundle(_options, bundle) {
			for (const [fileName, asset] of Object.entries(bundle)) {
				if (fileName.endsWith(".woff")) {
					delete bundle[fileName];
					continue;
				}
				if (fileName.endsWith(".css") && asset.type === "asset") {
					const raw =
						typeof asset.source === "string"
							? asset.source
							: new TextDecoder().decode(asset.source);
					asset.source = raw.replace(/,\s*url\([^)]+\.woff\)\s*format\(["']woff["']\)/gu, "");
				}
			}
		},
		name: "tsukaima:woff2-only",
	};
}

export default defineConfig({
	build: {
		cssCodeSplit: true,
	},
	clearScreen: false,
	plugins: [
		tanstackRouter({
			target: "react",
			autoCodeSplitting: true,
			generatedRouteTree: `src/route-tree.gen.ts`,
			routeFileIgnorePattern: "_modules",
		}),
		paraglideVitePlugin({
			project: "./project.inlang",
			outdir: "./src/paraglide",
			strategy: ["localStorage", "baseLocale"],
			emitTsDeclarations: true,
		}),
		react(),
		tailwindcss(),
		woff2OnlyPlugin(),
	],
	resolve: {
		alias: {
			"@": resolve(import.meta.dirname, "src"),
		},
	},
	server: {
		host: "127.0.0.1",
		port: 7421,
		proxy: {
			"/api": {
				changeOrigin: true,
				target: serverTarget,
			},
			"/rpc": {
				changeOrigin: true,
				target: serverTarget,
			},
			"/events": {
				changeOrigin: true,
				target: serverTarget,
			},
			// Media bytes are served by the host, not built by Vite. Without this entry the
			// browser asks the dev server for them and every transcript image fails to load.
			"/media": {
				changeOrigin: true,
				target: serverTarget,
			},
			"/ws": {
				changeOrigin: true,
				target: serverTarget,
				ws: true,
			},
		},
		strictPort: true,
	},
});
