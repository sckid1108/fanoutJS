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
  ["ESP32 deep sleep power consumption", []],
  ["buck converter ringing snubber", []],
  ["Rigol DS1054Z datasheet", []],
  ["how does a rainbow form", []],
  ["red panda habitat", []],
  ["Canada national parks", []],
  ["Rust programming language", []],
  ["CSS grid layout", []],
  ["Open Library Pride and Prejudice", []],
  ["Tokyo travel guide", []],
  ["Boeing 747 specifications", []],
  ["Ubuntu install guide", []],
  ["OpenStreetMap", []],
  ["Apollo 11 moon landing", []],
  ["Mount Fuji history", []],
  ["Godot 4 documentation", []],
  ["Claude Monet water lilies", []],
  ["Canberra Australia", []],
  ["京都 観光", []],
  ["如何安装Python", []],
  ["מגדל אייפל", []],
  ["שמש", []],
  ["東京タワー", []],
];
const images = ["Saturn V", "Apollo 11", "red panda", "Boeing 747", "Porsche 911", "Canon EOS R", "Eiffel Tower", "Boeing 737", "富士山", "富士山 夕日", "שמש", "Ailurus fulgens", "Monet water lilies", "Golden Gate Bridge", "African elephant", "Great Wall of China", "Sydney Opera House", "Taj Mahal", "Mount Everest", "Hubble Space Telescope", "Burj Khalifa", "Statue of Liberty", "Mars rover", "Giant panda", "Bald eagle", "Blue whale", "Ford Mustang", "Toyota Corolla", "東京タワー", "长城", "מגדל אייפל", "Louvre Pyramid", "Puffin", "King penguin", "Big Ben", "Orca", "Emperor penguin", "Golden retriever", "Giraffe", "Zebra", "Mount Rushmore", "Space Shuttle Discovery", "Fennec fox", "Koala"];
const client = await FanoutClient.create();
const report = { version: FANOUT_VERSION, started: new Date().toISOString(), runs: [] };
const cli = process.argv.slice(2);
for (const [preset, cases] of [["agent", web], ["images", images.map(q => [q, []])]]) {
  if (cli.includes("--web") && preset === "images" || cli.includes("--images") && preset === "agent") continue;
  for (const [query, expected] of cases) {
    const before = Date.now();
    const res = await client.webSearch(query, { preset, deepReadTopN: 0, maxResults: preset === "images" ? 3 : 5, forceFresh: true });
    const items = res.results.map(hit => ({
      title: hit.title, confidence: hit.confidence, page: hit.url, source: hit.engines.join(", "),
      url: hit.thumbnailUrl || hit.mediaUrl, original: hit.mediaUrl,
      matchingDomain: expected.length ? expected.some(d => new URL(hit.url).hostname === d || new URL(hit.url).hostname.endsWith("." + d)) : undefined
    }));
    const run = { preset, query, expected, ms: Date.now() - before, items, outcomes: res.engineOutcomes };
    if (cli.includes("--read") && preset === "agent" && items.length) {
      for (const [index, item] of items.entries()) {
        try {
          const page = await client.webFetch(item.page, { focusQuery: query, timeoutMs: 4800, maxOutputTokens: 600 });
          const excerpt = (page.compressedExcerpt || page.markdown || "").replace(/\s+/g," ").slice(0,480);
          if (excerpt.length > 125) { run.read = { index, title: page.title, excerpt }; break; }
        } catch { /* An inaccessible source does not invalidate the remaining candidates. */ }
      }
    }
    report.runs.push(run);
    // Respect Mwmbl's anonymous one request per second allowance.
    await pause(Math.max(0, 1100 - (Date.now() - before)));
  }
}
console.log(JSON.stringify(report, null, 2));
