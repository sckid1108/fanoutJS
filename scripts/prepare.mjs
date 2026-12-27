import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

// Git installs run prepare with dev dependencies. Release archives already contain the runtime.
if (existsSync("src/public.ts") && existsSync("node_modules/typescript/bin/tsc")) {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], {stdio:"inherit"});
  // npm ignores nested overrides in consumers. Ship the exact tested, patched parser graph.
  const { build } = await import("esbuild");
  const result = await build({
    stdin: { contents: 'export {DOMParser} from "linkedom";', resolveDir: process.cwd() },
    bundle: true, platform: "browser", format: "esm", target: "es2022", minify: true,
    outfile: "dist/reader/dom-runtime.js", metafile: true
  });
  const packages = new Set(Object.keys(result.metafile.inputs).filter(f => f.includes("node_modules/"))
    .map(f => f.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)[0]));
  const licenses = [...packages].sort().map(dir => {
    const file = readdirSync(dir).find(f => /^licen[sc]e(\.|$)/i.test(f));
    if (!file) throw new Error("Missing license for " + dir);
    return dir + "\n" + readFileSync(dir + "/" + file, "utf8");
  });
  writeFileSync("dist/reader/THIRD_PARTY.txt", licenses.join("\n\n"));
} else if (!existsSync("dist/reader/dom-runtime.js")) {
  throw new Error("Use npm ci with dev dependencies to build from source, or install the prebuilt tarball.");
}
