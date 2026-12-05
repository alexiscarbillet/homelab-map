// Precompresses the Vite build output (JS/CSS/SVG/JSON in dist/assets) so the server can send
// gzip without compressing on every request. Runs after `vite build`.
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const assets = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "assets");
let saved = 0;
for (const name of await readdir(assets)) {
  if (!/\.(js|css|svg|json)$/.test(name)) continue;
  const contents = await readFile(path.join(assets, name));
  const compressed = gzipSync(contents, { level: 9 });
  if (compressed.length >= contents.length) continue;
  await writeFile(path.join(assets, `${name}.gz`), compressed);
  saved += contents.length - compressed.length;
}
console.log(JSON.stringify({ event: "assets_compressed", savedBytes: saved }));
