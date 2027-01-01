// 拾袋应用版前端打包：空间版 client 源码（web/src）-> assets/js/bundle.js+css
// 用法：bun web/build.mjs（在工程根或 web/ 下均可）
import tailwind from "bun-plugin-tailwind";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outdir = join(here, "..", "app", "src", "main", "assets", "js");

const result = await Bun.build({
  entrypoints: [join(here, "src", "main.tsx")],
  outdir,
  naming: "bundle.[ext]",
  minify: true,
  target: "browser",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [tailwind],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
for (const out of result.outputs) {
  console.log(out.path, out.size, "bytes");
}
