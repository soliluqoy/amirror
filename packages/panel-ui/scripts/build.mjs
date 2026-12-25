import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist");
fs.mkdirSync(outDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "main.tsx")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
  jsx: "automatic",
});

const jsCode = result.outputFiles[0].text;
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AMirror</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--fg); font-size: 13px; }
    button, select, input { font: inherit; }
    ${fs.readFileSync(path.join(rootDir, "../../scripts/porcelain.css"), "utf8")}
    ${fs.readFileSync(path.join(rootDir, "src", "panel.css"), "utf8")}
  </style>
</head>
<body>
  <div id="root"></div>
  <script>${jsCode.replace(/<\/script>/gi, "<\\/script>")}</script>
</body>
</html>`;

fs.writeFileSync(path.join(outDir, "panel.html"), html, "utf8");
console.log(`Built panel-ui bundle: ${path.join(outDir, "panel.html")} (${html.length} bytes)`);
