import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.join(root, "dist");
const common = { absWorkingDir: root, bundle: true, write: false };

const [template, script, styles, server] = await Promise.all([
  readFile(path.join(root, "src/ui/index.html"), "utf8"),
  build({
    ...common,
    entryPoints: ["src/ui/app.mjs"],
    platform: "browser",
    format: "esm",
    minify: true,
  }),
  build({ ...common, entryPoints: ["src/ui/styles.css"], minify: true }),
  build({
    ...common,
    entryPoints: ["src/server/index.mjs"],
    external: ["node:sqlite"],
    platform: "node",
    format: "esm",
    target: "node20",
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
    outfile: "dist/server.mjs",
  }),
]);

function inline(html, marker, code) {
  if (html.split(marker).length !== 2) {
    throw new Error(`Expected one ${marker} marker in src/ui/index.html.`);
  }
  return html.replace(marker, () => code);
}

const htmlWithStyles = inline(template, "<!-- INLINE_STYLES -->", `<style>${styles.outputFiles[0].text}</style>`);
const app = inline(htmlWithStyles, "<!-- INLINE_SCRIPT -->", `<script type="module">${script.outputFiles[0].text}</script>`);

await mkdir(dist, { recursive: true });
await Promise.all([
  writeFile(path.join(dist, "app.html"), app),
  writeFile(server.outputFiles[0].path, server.outputFiles[0].contents),
]);
console.log("Built dist/app.html and dist/server.mjs");
