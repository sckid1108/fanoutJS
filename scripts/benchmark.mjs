// Run after building. Public synthetic queries only, no accounts and no persistent cache.
import { FanoutClient, FANOUT_VERSION } from "../dist/index.js";
import { setTimeout as pause } from "node:timers/promises";

const web = [
  ["Saturn V rocket", ["nasa.gov"]],
  ["JavaScript AbortController", ["developer.mozilla.org"]],
  ["Eiffel Tower opening hours", ["toureiffel.paris"]],
  ["Porsche 911 price", ["porsche.com"]],
  ["Python pathlib documentation", ["docs.python.org"]],
  ["CRISPR Cas9 clinical trial", ["pubmed.ncbi.nlm.nih.gov", "europepmc.org", "clinicaltrials.gov"]],
  ["James Webb Space Telescope latest news", ["nasa.gov", "esa.int", "space.com"]],
];
const images = ["Saturn V", "Apollo 11", "red panda", "Boeing 747", "Porsche 911", "Canon EOS R", "Eiffel Tower", "Boeing 737", "富士山", "富士山 夕日", "שמש"];
const client = await FanoutClient.create();
const report = { version: FANOUT_VERSION, started: new Date().toISOString(), runs: [] };
const cli = process.argv.slice(2);
for (const [preset, cases] of [["agent", web], ["images", images.map(q => [q, []])]]) {
  if (cli.includes("--web") && preset === "images" || cli.includes("--images") && preset === "agent") continue;
  for (const [query, expected] of cases) {
    const before = Date.now();
    const res = await client.webSearch(query, { preset, deepReadTopN: 0, maxResults: preset === "images" ? 3 : 5, forceFresh: true });
    const items = res.results.map(hit => ({
      title: hit.title, page: hit.url, source: hit.engines.join(", "),
      url: hit.thumbnailUrl || hit.mediaUrl, original: hit.mediaUrl,
      matchingDomain: expected.length ? expected.some(d => new URL(hit.url).hostname === d || new URL(hit.url).hostname.endsWith("." + d)) : undefined
    }));
    const run = { preset, query, expected, ms: Date.now() - before, items, outcomes: res.engineOutcomes };
    if (cli.includes("--read") && preset === "agent" && items.length) {
      try {
        const page = await client.webFetch(items[0].page, { focusQuery: query, timeoutMs: 5500, maxOutputTokens: 240 });
        run.read = { title: page.title, excerpt: (page.compressedExcerpt || page.markdown || "").slice(0, 380) };
      } catch (err) { run.read = { error: String(err).slice(0, 140) }; }
    }
    report.runs.push(run);
    // Respect Mwmbl's anonymous one request per second allowance.
    await pause(Math.max(0, 1100 - (Date.now() - before)));
  }
}
console.log(JSON.stringify(report, null, 2));
