import { build } from "esbuild";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../extension/", import.meta.url));
for (const size of [16, 48, 128]) await access(root + "icons/icon" + size + ".png");
await build({
  absWorkingDir: root, entryPoints: ["background.ts", "app.ts"], outdir: "dist",
  bundle: true, format: "esm", platform: "browser", target: "es2022", legalComments: "eof"
});
