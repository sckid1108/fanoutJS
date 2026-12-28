import { readFileSync } from "node:fs";
import { DOMParser } from "linkedom";
import { initExtensionApp } from "../extension/app.js";
import { describe, expect, it, vi } from "vitest";
import { FanoutClient, EngineRegistry, dispatchFanoutToolCall, EngineBlockedError } from "../src/index.js";
import type { EngineDefinition, EngineId, FetchTransport, TransportRequest, RawEngineHit } from "../src/types.js";
import { isKeyInSearchNamespace } from "../src/cache/order-tracker.js";
import { SqliteProviderUsage } from "../src/node.js";

const opts = { deepReadTopN: 0, forceFresh: true };
const account = { key: "fixture-secret-not-a-real-key", monthlyLimit: 1 };
function fake(reply: (r: TransportRequest) => unknown) {
  const requests: TransportRequest[] = [];
  const transport: FetchTransport = {
    name: "test", supportsRedirectHooks: true, async request(r) {
      requests.push(r);
      const text = JSON.stringify(reply(r));
      return {
        ok: true, status: 200, statusText: "OK", finalUrl: r.url, headers: {}, text, contentType: "application/json",
        truncated: false, byteLength: text.length, elapsedMs: 1
      };
    }
  };
  return { requests, transport };
}

const hit = (engine: EngineId, title: string, n = 1): RawEngineHit => ({
  engine, title, url: "https://example.org/" + engine + "/" + n, category: "general", snippet: "", rank: n
});
const provider = (id: EngineId, search: EngineDefinition["search"]): EngineDefinition => ({
  id, search, label: id, kind: "open_api", categories: ["general"], weight: 1, agentSafe: true, requiresKey: false, supportsSafeSearch: true
});
const empty = fake(() => ({ results: [] }));
const basics: EngineId[] = ["duckduckgo", "duckduckgo_extra", "wikipedia", "wikidata", "brave", "mwmbl", "bing", "qwant", "mojeek", "tavily_keyless"];
const providers = (f: (id: EngineId) => EngineDefinition["search"]) => basics.map(id => provider(id, f(id)));

describe("adaptive general search", () => {
  it("keeps compound subjects in fallback results without requiring every qualifier", async () => {
    const client = new FanoutClient({transport: empty.transport, extraEngines: providers(id => async () => id === "bing" ? [
      hit(id, "background-size CSS property | MDN"),
      hit(id, "CSS text-fit | MDN", 2),
      hit(id, "CSS object-fit: contain or cover", 3),
      hit(id, "Object fit basics", 4)
    ] : [])});
    const r = await client.webSearch("MDN CSS object-fit contain vs cover", {...opts, preset: "general"});
    expect(r.results.map(x => x.title).sort()).toEqual(["CSS object-fit: contain or cover", "Object fit basics"]);
    expect(r.results.every(x => x.confidence === "partial")).toBe(true);
    const fallback = await client.webSearch("CSS image-sizing background", {...opts, preset: "general"});
    expect(fallback.results.map(x => x.title)).toContain("background-size CSS property | MDN");
  });

  it("keeps abbreviated dates in primary sources alongside full month matches", async () => {
    const client = new FanoutClient({transport: empty.transport, extraEngines: providers(id => async () => id === "bing" ? [
      {...hit(id, "Voyager 2 at Neptune"), snippet: "NASA flyby August 1989"},
      {...hit(id, "Voyager 2 Neptune flyby - NASA", 2), snippet: "On Aug. 25, 1989", url: "https://www.nasa.gov/history/encounter"}
    ] : [])});
    const r = await client.webSearch("NASA Voyager 2 Neptune flyby August 1989", opts);
    expect(r.results.map(x => x.url)).toEqual(["https://www.nasa.gov/history/encounter", "https://example.org/bing/1"]);
  });

  it("prefers focused partial titles and collapses same-publisher article aliases", async () => {
    const slug = "30-years-ago-voyager-2s-historic-neptune-flyby";
    const client = new FanoutClient({transport: empty.transport, extraEngines: providers(id => async () => id === "bing" ? [
      {...hit(id, "List of NASA missions"), snippet: "Voyager 2 visited Neptune"},
      {...hit(id, "Neptune", 2), snippet: "Voyager 2 flyby 1989"},
      {...hit(id, "Voyager 2 at Neptune", 3), url: "https://archive.org/a"},
      {...hit(id, "30 Years Ago: Voyager 2’s Historic Neptune Flyby - NASA", 4), url: "https://www.nasa.gov/feature/" + slug},
      {...hit(id, "30 Years Ago: Voyager 2's Historic Neptune Flyby", 5), url: "https://www.jpl.nasa.gov/news/" + slug + "/"},
      {...hit(id, "30 Years Ago: Voyager 2's Historic Neptune Flyby", 6), url: "https://other.org/news/" + slug}
    ] : [])});
    const r = await client.webSearch("NASA Voyager 2 Neptune flyby August 1989", opts);
    expect(r.results.map(x => new URL(x.url).hostname.replace(/^www\.(jpl\.)?/, "")).sort())
      .toEqual(["archive.org", "nasa.gov", "other.org"]);
    expect(r.synthesizedContextMarkdown).not.toContain("List of NASA missions");
  });

  it("restricts archive matches to the quoted title to prevent incidental transcript matches", async () => {
    const { transport, requests } = fake(() => ({ response: { docs: [{ identifier: "apollo11", title: "Apollo 11" }] } }));
    const r = await new FanoutClient({ transport }).webSearch("Apollo 11", { ...opts, engines: "internet_archive" });
    expect(new URL(requests[0]!.url).searchParams.get("q")).toBe('title:"Apollo 11"');
    expect(r.results[0]?.url).toBe("https://archive.org/details/apollo11");
  });
  it("removes incidental keywords, routes travel to official results and respects overrides", async () => {
    const calls: string[] = [];
    const { transport } = fake(() => ({ results: [] }));
    const client = new FanoutClient({
      transport, extraEngines: providers(id => async () => {
        calls.push(id);
        return id === "bing" ? [hit(id, "JavaScript date hours"), hit(id, "Eiffel Tower on a postcard", 2),
        hit(id, "Official Eiffel Tower opening hours", 3)] : [];
      })
    });
    const r = await client.webSearch("Eiffel Tower opening hours", opts);
    expect(r.enginesUsed).toContain("openstreetmap");
    expect(r.enginesUsed).not.toContain("github");
    expect(r.results.map(x => x.title)).toEqual(["Official Eiffel Tower opening hours", "Eiffel Tower on a postcard"]);
    expect(calls.filter(x => x === "bing")).toHaveLength(1);
    calls.length = 0;
    await client.webSearch("Eiffel Tower opening hours", { ...opts, engines: "wikipedia" });
    expect(calls).toEqual(["wikipedia"]);
  });
  it("uses backup after weak hits and shares provider cooldown across clients", async () => {
    let blocked = 0;
    const registry = new EngineRegistry(providers(id => async () => {
      if (id === "brave") { blocked++; throw new EngineBlockedError(id, 429, "Throttled", 60000); }
      return [hit(id, id === "bing" ? "Saturn V moon rocket" : "Saturn visible tonight")];
    }));
    for (const q of ["Saturn V", "Saturn V rocket"]) {
      const client = new FanoutClient({ registry, transport: empty.transport });
      const r = await client.webSearch(q, opts);
      expect(r.results.map(x => x.engines)).toEqual([["bing"]]);
    }
    expect(blocked).toBe(1);
    expect(registry.getHealthSnapshots().find(x => x.id === "brave")).toMatchObject({ healthy: false, totalErrors: 1 });
  });
  it("returns when enough independent matches arrive, aborts slow I/O and avoids backup requests", async () => {
    const slow = vi.fn(), backup = vi.fn();
    const client = new FanoutClient({
      transport: empty.transport, extraEngines: providers(id => async (_, ctx) => {
        if (id === "brave") return new Promise((_, reject) => ctx.signal!.addEventListener("abort", () => { slow(); reject(new Error("stop")); }));
        if (id === "bing") backup();
        return [hit(id, "red panda")];
      })
    });
    const r = await client.webSearch("red panda", { ...opts, maxResults: 2 });
    expect(r.results).toHaveLength(2);
    expect(slow).toHaveBeenCalledOnce();
    expect(backup).not.toHaveBeenCalled();
    expect(client.registry.getHealthSnapshots().find(x => x.id === "brave")?.totalErrors).toBe(0);
  });
  it("never starts a fallback wave after caller cancellation", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const calls: string[] = [];
    const client = new FanoutClient({
      transport: empty.transport, extraEngines: providers(id => async (_, ctx) => {
        calls.push(id); started();
        return new Promise((_, reject) => ctx.signal!.addEventListener("abort", () => reject(new Error("done"))));
      })
    });
    const pending = client.webSearch("red panda", { ...opts, signal: controller.signal });
    await ready;
    controller.abort(new Error("user cancelled"));
    await expect(pending).rejects.toThrow("user cancelled");
    expect(calls).not.toContain("bing");
  });
  it("parses the nested Mwmbl response and rejects an unavailable envelope", async () => {
    let reply: unknown = { results: [{ title: "A subject", url: "https://example.org", content: "One" }] };
    const client = new FanoutClient({ transport: fake(() => reply).transport });
    const search = () => client.webSearch("subject", { ...opts, engines: "mwmbl" });
    expect((await search()).results[0].snippet).toBe("One");
    expect((await search()).engineOutcomes[0].skippedReason).toBe("circuit_open");
    reply = {};
    const retry = await new FanoutClient({ transport: client.transport }).webSearch("subject", { ...opts, engines: "mwmbl" });
    expect(retry.engineOutcomes[0].error).toMatch(/Missing API/);
  });
});

describe("live result quality and provider recovery", () => {
  it("drops dead pages and unrelated landing redirects, keeping a real move and a ranked replacement", async () => {
    const reads: string[] = [];
    const transport: FetchTransport = {
      name: "moved", supportsRedirectHooks: true, async request(req) {
        const n = new URL(req.url).pathname.split("/").pop()!;
        reads.push(n);
        const heading = n === "1" ? "News | University" : n === "3" ? "Sensor connectors" : "Page not found";
        const text = "<html><head><title>" + heading + "</title></head><body><p>" + heading + "</p></body></html>";
        return {
          ok: n !== "2", status: n === "2" ? 410 : 200, statusText: "Gone",
          finalUrl: n === "1" ? "https://example.org/about/news/" : n === "3" ? "https://example.org/" : req.url,
          headers: {}, text, contentType: "text/html", truncated: false, byteLength: text.length, elapsedMs: 1
        };
      }
    };
    const client = await FanoutClient.create({transport, extraEngines: providers(id => async () =>
      id === "mwmbl" ? [1,2,3,4,5].map(n => hit(id, "Sensor connectors", n)) : [])});
    const r = await client.webSearch("sensor connectors", {maxResults:4, deepReadTopN:4});
    expect(reads.sort()).toEqual(["1","2","3","4"]);
    expect(r.results.map(x => x.url)).toEqual(["https://example.org/mwmbl/3","https://example.org/mwmbl/5"]);
    expect(r.results[0].liveFetchStatus).toBe("ok");
    expect(r.synthesizedContextMarkdown).not.toMatch(/News \| University|Page not found/i);
    expect(r.warnings?.join()).toMatch(/redirect/i);
    expect(r.warnings?.join()).toMatch(/410/);
  });
  it("puts readable evidence ahead of a temporary outage without deleting its status", async () => {
    const client=await FanoutClient.create({
      extraEngines: providers(id => async () => id === "bing" ? [1,2].map(n=>hit(id,"Sensor connectors",n)) : []),
      transport:{name:"outage",supportsRedirectHooks:true,async request(req) {
        const ok=req.url.endsWith("/2");
        const text="<p>Sensor connectors for industrial equipment.</p>";
        return {ok,status:ok?200:503,statusText:"Busy",headers:{},finalUrl:req.url,text,contentType:"text/html",
          truncated:false,byteLength:text.length,elapsedMs:1};
      }}
    });
    const r=await client.webSearch("sensor connectors",{deepReadTopN:2});
    expect(r.results.map(x=>[x.url,x.liveFetchStatus])).toEqual([
      ["https://example.org/bing/2","ok"],["https://example.org/bing/1","unavailable"]
    ]);
  });
  it("asks another provider when a single source fills the limit and ignores search listings", async () => {
    const client = new FanoutClient({transport: empty.transport,extraEngines: providers(id => async () =>
      id === "mwmbl" ? [hit(id,"USB connections make snooping easy"),hit(id,"You searched for USB connections",2)]
      : id === "bing" ? [hit(id,"Overview of USB standards, connections and functions")] : [])});
    const r = await client.webSearch("USB connections", {...opts,maxResults:1});
    expect(r.results[0].engines).toEqual(["bing"]);
    expect((await client.webSearch("USB connections", {...opts,maxResults:5})).results.map(x=>x.title))
      .toEqual(["Overview of USB standards, connections and functions","USB connections make snooping easy"]);
  });
  it("distinguishes script translations and CAPTCHA pages from genuine empty search results", async () => {
    const transport: FetchTransport = {name:"html", async request(req) {
      const text = req.url.includes("mojeek") ? "<html><head><title>Captcha</title></head><body>JavaScript is required to complete this challenge.</body></html>"
        : "<html><body><form action='/'><input name='q'></form>" + (req.url.includes("empty") ?
          "<p>No results found.</p>" : '<script>{"noResults":"No results found."}</script>') + "</body></html>";
      return {ok:true,status:200,statusText:"OK",headers:{},finalUrl:req.url,text,contentType:"text/html",
        truncated:false,byteLength:text.length,elapsedMs:1};
    }};
    const c=await FanoutClient.create({transport});
    const r=await c.webSearch("sensor", {...opts,engines:["mojeek","qwant","qwant_images"]});
    expect(r.engineOutcomes.filter(o=>o.ok)).toEqual([]);
    expect(r.engineOutcomes.find(o=>o.engine==="mojeek")?.error).toMatch(/challenge/i);
    const retry=await c.webSearch("empty", {...opts,engines:["mojeek","qwant"]});
    expect(retry.engineOutcomes.find(o=>o.engine==="mojeek")?.skippedReason).toBe("circuit_open");
    expect(retry.engineOutcomes.find(o=>o.engine==="qwant")).toMatchObject({ok:true,hitCount:0});
  });
  it("keeps a topic-specific MDN request and prevents optimization flags becoming Bing exclusions", async () => {
    const {transport,requests}=fake(()=>({documents:[]}));
    const c=await FanoutClient.create({transport});
    await c.webSearch("JavaScript Array map MDN",{...opts,engines:"mdn"});
    await c.webSearch("gcc -O3 vs -O2 -clang",{...opts,engines:"bing"});
    await c.webSearch("LM7912 -12V",{...opts,engines:"bing"});
    expect(requests.map(req=>new URL(req.url).searchParams.get("q"))).toEqual([
      "Array map","gcc optimization O3 vs O2 -clang","LM7912 -12V"
    ]);
  });
  it("respects both seconds and HTTP dates before retrying web and image providers", async () => {
    const now=Date.UTC(2026,0,1);
    const clock=vi.spyOn(Date,"now").mockReturnValue(now);
    try {
      const calls:string[]=[];
      const c=new FanoutClient({transport:{name:"busy",async request(req) {
        const host=new URL(req.url).hostname;
        calls.push(host);
        return {ok:false,status:503,statusText:"Busy",headers:{"retry-after":host==="search.brave.com" ? "20" : new Date(now+40000).toUTCString()},
          finalUrl:req.url,text:"",contentType:"text/html",truncated:false,byteLength:0,elapsedMs:1};
      }}});
      const probe=()=>c.webSearch("sensor",{...opts,engines:["brave","openverse"]});
      await probe();
      clock.mockReturnValue(now+21000);
      await probe();
      expect(calls).toEqual(["search.brave.com","api.openverse.org","search.brave.com"]);
      clock.mockReturnValue(now+40000);
      await probe();
      expect(calls.slice(3)).toEqual(["api.openverse.org"]);
    } finally {clock.mockRestore();}
  });
});

describe("visible results and fallback behavior", () => {
  it("shows provider counts and thumbnail in the extension without starting a second search", async () => {
    const html = readFileSync("extension/app.html", "utf8");
    const doc = new DOMParser().parseFromString(html, "text/html") as unknown as Document;
    const { transport, requests } = fake(() => ({ results: [{ title: "Test photo", url: "https://example.org/1.jpg", thumbnail: "https://example.org/tn.jpg" }] }));
    const client = new FanoutClient({ transport });
    initExtensionApp(doc, client);
    doc.querySelector("#search-safe option[value=off]")!.setAttribute("selected", "");
    (doc.getElementById("search-query") as HTMLInputElement).value = "Test photo";
    (doc.getElementById("search-engines") as HTMLInputElement).value = "openverse";
    (doc.getElementById("search-deep") as HTMLInputElement).checked = false;
    doc.getElementById("search-form")!.dispatchEvent(new doc.defaultView!.Event("submit"));
    await vi.waitFor(() => expect(doc.querySelector("#health-rows")?.textContent).toContain("openverse"));
    expect(doc.querySelector("#hits-container img")?.getAttribute("src")).toBe("https://example.org/tn.jpg");
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0].url).searchParams.get("mature")).toBe("true");
  });
  it("deduplicates the same Wikimedia file across direct upload and Special:FilePath views", async () => {
    const { transport } = fake(r => r.url.includes("wbsearchentities") ? { search: [{ id: "Q2", label: "Canon EOS R" }] } :
      r.url.includes("wbgetclaims") ? { claims: { P18: [{ mainsnak: { datavalue: { value: "Camera.jpg" } } }] } } :
        {
          query: {
            pages: [{
              title: "File:Camera.jpg", imageinfo: [{
                mime: "image/jpeg", descriptionurl: "https://commons.wikimedia.org/wiki/File:Camera.jpg",
                url: "https://upload.wikimedia.org/a/Camera.jpg"
              }]
            }]
          }
        });
    const r = await new FanoutClient({ transport }).webSearch("Canon EOS R", { ...opts, engines: "wikidata_images,wikicommons_images" });
    expect(r.results).toHaveLength(1);
    expect(r.results[0].engines.sort()).toEqual(["wikicommons_images", "wikidata_images"]);
  });
  it("uses publisher links instead of Bing tracking URLs and still filters private destinations", async () => {
    const links = ["https://journal.example.org/story", "http://127.0.0.1/test"];
    const { transport } = fake(() => ({}));
    transport.request = async req => {
      const text = "<rss><channel>" + links.map(link => "<item><title>Breaking news</title><link>https://www.bing.com/news/apiclick.aspx?url=" + encodeURIComponent(link) + "</link></item>").join("") + "</channel></rss>";
      return { ok: true, status: 200, statusText: "OK", headers: {}, finalUrl: req.url, contentType: "application/xml", text, truncated: false, byteLength: text.length, elapsedMs: 1 };
    };
    const client = await FanoutClient.create({ transport });
    const r = await client.webSearch("breaking news", { ...opts, engines: "bing_news" });
    expect(r.results.map(hit => hit.url)).toEqual([links[0]]);
  });
  it("retains completed matches when a provider ignores the deadline", async () => {
    const client = new FanoutClient({
      transport: empty.transport, extraEngines: providers(id => async () => {
        if (id === "brave") return new Promise(() => { });
        return id === "bing" ? [hit(id, "Saturn V")] : [];
      })
    });
    const r = await client.webSearch("Saturn V", { ...opts, timeoutMs: 100 });
    expect(r.results.map(x => x.title)).toEqual(["Saturn V"]);
    expect(r.engineOutcomes.find(o => o.engine === "brave")?.skippedReason).toBe("stopped");
  });
});

describe("image lookup", () => {
  it("keeps museum artist names and exact scientific names searchable in image results", async () => {
    const { transport } = fake(r => {
      if (r.url.includes("api.artic.edu")) return { data: [
        { title: "Water Lilies", artist_display: "Claude Monet\nFrench", id: 1, image_id: "abc", is_public_domain: true },
        { title: "Water Lilies", artist_display: "Another Painter", id: 2, image_id: "def", is_public_domain: true }
      ] };
      if (r.url.includes("api.inaturalist.org")) return { results: [
        { id: 3, name: "Ailurus fulgens", preferred_common_name: "Red Panda",
          default_photo: { medium_url: "https://example.org/panda.jpg", license_code: "cc-by" } }
      ] };
      return { results: [] };
    });
    const client = new FanoutClient({ transport });
    const pictures = { ...opts, preset: "images" as const };
    const paintings = await client.webSearch("Monet water lilies", pictures);
    expect(paintings.results.map(x => x.title)).toEqual(["Water Lilies — Claude Monet"]);
    const animal = await client.webSearch("Ailurus fulgens", pictures);
    expect(animal.results.map(x => x.title)).toEqual(["Ailurus fulgens"]);
  });
  it("preserves the subject and excludes similarly named models and celebrations", async () => {
    const { transport, requests } = fake(r => {
      if (r.url.startsWith("https://images-api.nasa.gov/")) return {
        collection: {
          items:
            ["Apollo 11 50th Anniversary", "Apollo 12", "Apollo 11 spacecraft"].map((title, i) => ({
              data: [{ title, nasa_id: "im" + i }], links: [{ href: "https://example.org/" + i + ".jpg" }]
            }))
        }
      };
      return { results: [] };
    });
    const client = new FanoutClient({ transport });
    const r = await client.webSearch("Show me images of Apollo 11", opts);
    expect(requests.some(r => new URL(r.url).searchParams.get("q") === "Apollo 11")).toBe(true);
    expect(r.results.map(x => x.mediaUrl)).toEqual(["https://example.org/2.jpg"]);
    expect(r.formattedOutput).toContain("https://example.org/2.jpg");
  });
  it("rejects a surname and a town when Commons only matches the last word", async () => {
    const { transport } = fake(r => r.url.includes("commons.wikimedia") ? {
      query: {
        pages:
          ["יצחק שמש", "בית שמש", "שמש בשקיעה"].map((title, index) => ({
            index, title: "File:" + title + ".jpg",
            imageinfo: [{ mime: "image/jpeg", descriptionurl: "https://example.org/" + index, url: "https://example.org/" + index + ".jpg" }]
          }))
      }
    } : { results: [] });
    const c = new FanoutClient({ transport });
    const r = await c.webSearch("שמש", { ...opts, preset: "images" });
    expect(r.results.map(x => x.title)).toEqual(["שמש בשקיעה"]);
  });
  it("uses the exact Wikidata item, excludes deprecated claims and keeps links distinct", async () => {
    const { requests, transport } = fake(r => r.url.includes("wbsearchentities") ?
      { search: [{ id: "Q1", label: "Canon EOS R System" }, { id: "Q2", label: "Canon EOS R" }] } :
      { claims: { P18: ["Wrong.jpg", "Camera.jpg"].map((value, i) => ({ rank: i ? "normal" : "deprecated", mainsnak: { datavalue: { value } } })) } });
    const r = await new FanoutClient({ transport }).webSearch("Canon EOS R", { ...opts, engines: "wikidata_images" });
    expect(requests[1].url).toContain("entity=Q2");
    expect(r.results).toHaveLength(1);
    expect(r.results[0].mediaUrl).toContain("Camera.jpg");
    expect(r.results[0].url).toContain("/wiki/File:");
  });
  it("only contacts strict-capable providers even on fallback", async () => {
    const { requests, transport } = fake(() => ({ results: [{ title: "Saturn V", url: "https://example.org/1.jpg", mature: true }] }));
    const r = await new FanoutClient({ transport }).webSearch("Saturn V", { ...opts, preset: "images", safeSearch: true });
    expect(r.results).toHaveLength(0);
    expect(requests.map(r => new URL(r.url).hostname).sort()).toEqual(["api.openverse.org", "lite.qwant.com", "www.bing.com", "www.google.com"]);
    const strict = requests.map(r => new URL(r.url).searchParams);
    for (const [name, value] of [["mature", "false"], ["s", "2"], ["adlt", "strict"], ["safe", "active"]]) {
      expect(strict.some(params => params.get(name) === value)).toBe(true);
    }
  });
  it("recognizes adaptive and fixed search scopes during namespace invalidation", () => {
    for (const scope of ["standard|v2r4-exact|bing|adaptive-v2-live:bing|fixed-list|", "verified|v2r4-similar|bing|", "standard|v2r3-exact|bing|adaptive-v2-live:bing|fixed-list|", "verified|v2r3-similar|bing|", "standard|v2-exact|bing|"]) {
      expect(isKeyInSearchNamespace("search:" + scope + "lang=en|safe=off")).toBe(true);
      expect(isKeyInSearchNamespace("search:ns=team|" + scope + "lang=en|safe=off", "team")).toBe(true);
      expect(isKeyInSearchNamespace("search:ns=team|beta|" + scope + "lang=en|safe=off", "team")).toBe(false);
    }
  });
  it("passes explicit Off through each keyless SafeSearch adapter", async () => {
    const { transport, requests } = fake(() => ({ results: [], data: [], RelatedTopics: [] }));
    const client = await FanoutClient.create({ transport });
    for (const [engine, param, value] of [
      ["duckduckgo", "kp", "-2"], ["duckduckgo_extra", "kp", "-2"], ["marginalia", "nsfw", "0"],
      ["reddit", "include_over_18", "on"], ["peertube", "nsfw", "both"], ["mojeek", "safe", "0"],
      ["brave", "safesearch", "off"], ["google", "safe", "off"], ["bing", "adlt", "off"],
      ["qwant", "s", "0"], ["yahoo", "vm", "p"], ["yandex", "fyandex", "0"],
      ["bing_news", "adlt", "off"], ["yahoo_news", "vm", "p"], ["google_images", "safe", "off"],
      ["bing_images", "adlt", "off"], ["qwant_images", "s", "0"], ["openverse", "mature", "true"]
    ] as const) {
      requests.length = 0;
      await client.webSearch("Saturn V", { ...opts, engines: engine, safeSearch: false });
      expect(requests.length, engine).toBeGreaterThan(0);
      expect(new URL(requests[0].url).searchParams.get(param), engine).toBe(value);
    }
  });
  it("disables upstream filtering and retains mature items when safeSearch is false", async () => {
    const usage = new SqliteProviderUsage(":memory:");
    try {
      const { requests, transport } = fake(() => ({
        results: [{ title: "Saturn V", url: "https://example.org/1.jpg", img_src: "https://example.org/1.jpg", mature: true }],
        hits: [{ pageURL: "https://example.org/p", tags: "Saturn V", webformatURL: "https://example.org/p.jpg" }]
      }));
      const client = new FanoutClient({
        transport,
        providers: {
          usage,
          accounts: { pixabay: account },
          searxng: { endpoint: "https://search.example.org" }
        }
      });
      const r = await client.webSearch("Saturn V", {
        ...opts,
        engines: ["openverse", "pixabay", "searxng_images", "mojeek", "yandex"],
        safeSearch: false
      });
      expect(r.results.some(hit => hit.engines.includes("openverse") && hit.mediaUrl === "https://example.org/1.jpg")).toBe(true);
      const byHost = new Map(requests.map(req => [new URL(req.url).hostname, new URL(req.url).searchParams]));
      expect(byHost.get("api.openverse.org")?.get("mature")).toBe("true");
      expect(byHost.get("pixabay.com")?.get("safesearch")).toBe("false");
      expect(byHost.get("search.example.org")?.get("safesearch")).toBe("0");
      expect(byHost.get("www.mojeek.com")?.get("safe")).toBe("0");
      expect(byHost.get("yandex.com")?.get("fyandex")).toBe("0");
    } finally { usage.close(); }
  });
  it("sends Off to both optional bridges and skips SearXNG for strict searches", async () => {
    const usage = new SqliteProviderUsage(":memory:");
    try {
      const { requests, transport } = fake(() => ({ results: [] }));
      const client = new FanoutClient({ transport, providers: {
        usage, accounts: { brave: { ...account, monthlyLimit: 2 } },
        searxng: { endpoint: "https://search.example.org" }
      } });
      for (const engines of ["brave_api", "brave_api_images", "searxng", "searxng_images"] as const) {
        requests.length = 0;
        await client.webSearch("Puffin", { ...opts, engines, safeSearch: false });
        expect(requests).toHaveLength(1);
        expect(new URL(requests[0].url).searchParams.get("safesearch")).toBe(engines.startsWith("brave") ? "off" : "0");
      }
      requests.length = 0;
      await client.webSearch("Puffin", { ...opts, engines: ["searxng", "searxng_images", "openverse"], safeSearch: true });
      expect(requests.map(r => new URL(r.url).hostname)).toEqual(["api.openverse.org"]);
    } finally { usage.close(); }
  });
  it("keeps Off independent of default and strict across the persistent Pixabay cache", async () => {
    const usage = new SqliteProviderUsage(":memory:");
    try {
      const { requests, transport } = fake(req => {
        const mode = new URL(req.url).searchParams.get("safesearch");
        return { hits: [{pageURL:"https://example.org/p",tags:"Sky",webformatURL:"https://example.org/"+mode+".jpg"}] };
      });
      const c = new FanoutClient({transport,providers:{usage,accounts:{pixabay:{...account, monthlyLimit:4}}}});
      const run = async (safeSearch?:boolean) => (await c.webSearch("Sky",{...opts,engines:"pixabay",safeSearch})).results[0]?.mediaUrl;
      expect(await run()).toBe("https://example.org/true.jpg");
      expect(await run(false)).toBe("https://example.org/false.jpg");
      expect(await run(true)).toBe("https://example.org/true.jpg");
      expect(await run(false)).toBe("https://example.org/false.jpg");
      expect(await run()).toBe("https://example.org/true.jpg");
      expect(requests).toHaveLength(2);
    } finally { usage.close(); }
  });
  it("propagates Off through the tool, including sensitivity flags without excluding ordinary hits", async () => {
    const {requests,transport}=fake(()=>({results:[
      {url:"https://example.org/one.jpg",title:"Sun A",mature:false},
      {url:"https://example.org/two.jpg",title:"Sun B",sensitivity:["sensitive_text"]},
      {url:"https://example.org/three.jpg",title:"Sun C",mature:true}
    ]}));
    const c=new FanoutClient({transport});
    const run=(safe_search:boolean)=>dispatchFanoutToolCall(c,"web_search",{query:"Sun",engines:"openverse",deep_read:0,safe_search});
    const off=await run(false);
    for(const title of ["Sun A","Sun B","Sun C"]) expect(off).toContain(title);
    expect(new URL(requests[0].url).searchParams.get("unstable__include_sensitive_results")).toBe("true");
    const strict=await run(true);
    expect(strict).toContain("Sun A");
    expect(strict).not.toMatch(/Sun B|Sun C/);
    expect(await run(false)).toContain("Sun C");
    expect(requests).toHaveLength(2);
  });
  it("keeps both old and new Marginalia requests unfiltered when Off", async () => {
    const {requests,transport}=fake(req=>req.url.includes("api2.")?{}:{results:[]});
    await new FanoutClient({transport}).webSearch("topic",{...opts,engines:"marginalia",safeSearch:false});
    expect(requests.map(req=>new URL(req.url).searchParams.get("nsfw"))).toEqual(["0","0"]);
  });
  it("allows the MCP tool to request the image preset", async () => {
    const client = new FanoutClient({ transport: fake(() => ({ results: [{ title: "Water lily", url: "https://example.org/flower.jpg" }] })).transport });
    const output = await dispatchFanoutToolCall(client, "web_search", { query: "Water lily", preset: "images" });
    expect(output).toContain("flower.jpg");
  });
});

describe("opt-in providers and metering", () => {
  it("never enables credentials implicitly and refuses keys without accounting", async () => {
    const c = new FanoutClient();
    await expect(c.webSearch("topic", { engines: "exa" })).rejects.toThrow(/Unknown engine/);
    expect(() => new FanoutClient({ providers: { accounts: { exa: account } } })).toThrow(/usage store/);
  });
  it("reserves a single shared Brave allowance before concurrent web and image requests", async () => {
    const usage = new SqliteProviderUsage(":memory:");
    try {
      const { requests, transport } = fake(() => ({ web: { results: [] }, results: [] }));
      const clients = [1, 2].map(() => new FanoutClient({ transport, providers: { accounts: { brave: account }, usage } }));
      const result = await Promise.all(clients.map((c, i) => c.webSearch("red panda", { ...opts, engines: i ? "brave_api_images" : "brave_api" })));
      expect(requests).toHaveLength(1);
      expect(result.filter(r => r.engineOutcomes[0].ok)).toHaveLength(1);
      expect(clients[0].getStatus().providerUsage[0]).toMatchObject({ used: 1, limit: 1 });
      expect(requests[0].headers?.["X-Subscription-Token"]).toBe(account.key);
      expect(() => requests[0].onRedirectHop!("https://example.org", 1)).toThrow();
      expect(usage.reserve("brave", "2035-07", 1)).toBe(true);
      expect(usage.reserve("brave", "2035-07", 1)).toBe(false);
      expect(usage.reserve("brave", "2035-08", 1)).toBe(true);
    } finally { usage.close(); }
  });
  it("redacts transport errors and counts failed requests", async () => {
    const usage = new SqliteProviderUsage(":memory:");
    try {
      const { transport, requests } = fake(r => { throw new Error(r.url) });
      const c = new FanoutClient({ transport, providers: { usage, accounts: { pixabay: account } } });
      for (let i = 0; i < 2; i++) {
        const r = await c.webSearch("topic", { ...opts, engines: "pixabay" });
        expect(r.engineOutcomes[0].ok).toBe(false);
        expect(JSON.stringify([r, c.getStatus()])).not.toContain(account.key);
      }
      expect(requests).toHaveLength(1);
    } finally { usage.close(); }
  });
  it.each(["exa", "tavily", "pexels", "pixabay", "brave_api_images"] as const)("maps %s records to results", async id => {
    const usage = new SqliteProviderUsage(":memory:");
    const url = "https://example.org/page", title = "Porcupine", pic = url + ".jpg";
    const { requests, transport } = fake(() => ({
      results: [{ title, url, properties: { url: pic } }],
      photos: [{ url, alt: title, src: { large: pic } }], hits: [{ pageURL: url, tags: title, webformatURL: pic }]
    }));
    try {
      const c = new FanoutClient({ transport, providers: { usage, accounts: { [id === "brave_api_images" ? "brave" : id]: account } } });
      const run = () => c.webSearch(title, { ...opts, engines: id });
      const r = await run();
      expect(r.results[0]).toMatchObject({ title, url });
      if (id === "exa" || id === "tavily") {
        expect(requests[0].method).toBe("POST");
        expect(JSON.parse(requests[0].body!)).toMatchObject(id === "exa" ? { type: "lite" } : { search_depth: "basic" });
      } else expect(r.results[0].mediaUrl).toBe(pic);
      if (id === "pixabay") expect((await run()).results[0].mediaUrl).toBe(pic);
      expect(requests).toHaveLength(1);
    } finally { usage.close(); }
  });
  it("restricts SearXNG to operator-selected engines and surfaces partial responses", async () => {
    const { transport, requests } = fake(() => ({
      results: [{ title: "Cat", url: "https://example.org", img_src: "https://example.org/cat.jpg" }],
      unresponsive_engines: [["other", "timeout"]]
    }));
    const c = new FanoutClient({ transport, providers: { searxng: { endpoint: "https://search.example.org", imageEngines: ["brave.images", "wikicommons.images"] } } });
    const r = await c.webSearch("cat", { ...opts, engines: "searxng_images" });
    expect(new URL(requests[0].url).searchParams.get("engines")).toBe("brave.images,wikicommons.images");
    expect(r.results[0].mediaUrl).toContain("cat.jpg");
    expect(r.engineOutcomes[0].partialFailure).toBe(true);
    await c.webSearch("!google cat", { ...opts, engines: "searxng_images" });
    expect(requests).toHaveLength(1);
  });
});
