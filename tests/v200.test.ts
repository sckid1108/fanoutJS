import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, dispatchFanoutToolCall, EngineRegistry, FanoutClient, HttpError,
  LocalDocumentIndex, MemoryCacheStore, RedirectNotFollowedError, type EngineDefinition,
  type FetchTransport, type RawEngineHit } from "../src/public.js";
import { planSearch, runPlan } from "../src/engines/routing.js";

const noRead = {deepReadTopN: 0};
function row(title: string, engine = "my_catalog", rank = 1): RawEngineHit {
  return { title, snippet: "", engine, rank, category: "general", url: "https://example.org/" + rank };
}
function provider(search: EngineDefinition["search"]): EngineDefinition {
  return {id:"my_catalog", label:"Catalog", categories:["general","images"], kind:"open_api",
    requiresKey:false, agentSafe:true, supportsSafeSearch:true, weight:1, search};
}
function clientFor(search: EngineDefinition["search"]) {
  return new FanoutClient({extraEngines:[provider(search)], settings:{engines:["my_catalog"],reader:{respectRobotsTxt:false}}});
}
function reply(build: (url: URL) => unknown, status=200): FetchTransport {
  return {name:"fixture", supportsRedirectHooks:true, async request(req) {
    const text = JSON.stringify(build(new URL(req.url)));
    return {status, ok: status === 200, statusText:"test", headers:{}, contentType:"application/json", text,
      truncated:false, byteLength:text.length, finalUrl:req.url, elapsedMs:1};
  }};
}
describe("v2 public contracts", () => {
  it("reuses identical searches but isolates changed facts and opt-in approximate results", async () => {
    const adapter = vi.fn(async (q:string) => [row(q)]);
    const c = clientFor(adapter);
    const q = "what is the population of Paris in 2025";
    await c.webSearch(q, noRead);
    expect((await c.webSearch(q, noRead)).fromCache).toBe(true);
    const next = q.replace("Paris","London");
    expect((await c.webSearch(next, noRead)).results[0].title).toBe(next);
    expect((await c.webSearch(q, {...noRead,allowParaphraseCache:true})).fromCache).toBe(false);
    expect(adapter).toHaveBeenCalledTimes(3);
  });
  it("prevents routing or per-call engines from exceeding the YAML allowlist", async () => {
    const c = new FanoutClient({ settingsYaml:"search:\n  adaptive: true\n  engines: [wikipedia]\n" });
    expect(c.getStatus().adaptive).toBe(false);
    expect(c.registry.resolveEngines(c.settings,{preset:"all"})).toEqual(["wikipedia"]);
    await expect(c.webSearch("astronomy",{engines:["bing"]})).rejects.toThrow(/outside/);
    expect(new FanoutClient({settings:{engines:[...DEFAULT_SETTINGS.engines]}}).getStatus().adaptive).toBe(false);
  });
  it("shares scoped statistics, keeps the original transport and validates before dispatch", async () => {
    const adapter = vi.fn(async () => [row("Orion")]);
    const parent = clientFor(adapter);
    const t = reply(()=>({}));
    const scoped = parent.withTransport(t);
    expect(scoped.registry).toBe(parent.registry);
    expect(parent.transport).not.toBe(t);
    for (const n of [NaN, Infinity,-1]) await expect(scoped.webSearch("Orion",{timeoutMs:n})).rejects.toThrow();
    await scoped.webSearch("Orion",noRead);
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(parent.getStatus().savings.totalSearches).toBe(1);
  });
  it("passes tool options to adapters and enforces result bounds", async () => {
    const c = clientFor(async (q,ctx) => {
      expect(ctx.language).toBe("ja-JP");
      expect(ctx.safeSearch).toBe(true);
      return [row(q),row("Another result","my_catalog",2)];
    });
    const value = await dispatchFanoutToolCall(c,"web_search",{query:"Osaka",language:"ja-JP",safe_search:true,max_results:1,deep_read:0});
    expect(value).toContain("Osaka");
    expect(value).not.toContain("Another result");
  });
  it("keeps a usable preview after a broken thumbnail and rechecks on the next call", async () => {
    const c = clientFor(async () => [1,2].map(n=>({...row("Castle","my_catalog",n),category:"images" as const,
      mediaUrl:"https://example.org/"+n+".jpg"})));
    for (const n of [2,1]) {
      const result = await c.webSearch("Castle",{...noRead,maxResults:1,verifyPreview:async url=>url.endsWith(n+".jpg")});
      expect(result.results[0]?.mediaUrl).toBe("https://example.org/"+n+".jpg");
    }
  });
  it("distinguishes access denial and opaque redirects from page removal", async () => {
    const c = new FanoutClient({transport:reply(()=>({}),403),settings:{reader:{respectRobotsTxt:false}}});
    const url="https://example.org/denied";
    const failure=await c.webFetch(url).catch(e=>e);
    expect(failure).toBeInstanceOf(HttpError);
    expect(failure).toMatchObject({status:403,url});
    const redirected=c.withTransport({name:"opaque",supportsRedirectHooks:true,async request(){throw new RedirectNotFollowedError(url);}});
    await expect(redirected.webFetch(url)).rejects.toBeInstanceOf(RedirectNotFollowedError);
  });
  it("rejects an oversized replacement before evicting existing documents", () => {
    const db = new LocalDocumentIndex({maxDocuments:1,maxBytes:1024});
    db.indexDocument({id:"a",title:"A",markdown:"alpha"});
    expect(()=>db.indexDocument({id:"a",title:"B",markdown:"β".repeat(2000)})).toThrow();
    expect(()=>db.indexDocument({id:"b",title:"C",markdown:"gamma"})).toThrow();
    expect(db.getDocument("a")?.markdown).toBe("alpha");
    expect(()=>new MemoryCacheStore(10,-1)).toThrow();
  });
  it("records a planner deadline exactly once when an adapter ignores cancellation", async () => {
    const registry = new EngineRegistry([provider(()=>new Promise(()=>{}))]);
    const c = new FanoutClient({registry});
    const plan = {query:"Mercury",image:false,primary:["my_catalog"],backup:[],score:()=>1};
    const res = await runPlan(registry,plan,{transport:c.transport,dom:c.dom,maxPerEngine:2,timeoutMs:35},1);
    expect(res.outcomes[0].stopReason).toBe("deadline");
    expect(registry.getHealthSnapshots().find(x=>x.id==="my_catalog")).toMatchObject({totalCalls:1,totalErrors:1});
  });
});
describe("relevance regressions from live inspection", () => {
  const registry = new EngineRegistry();
  const score = (q:string, image=true) => planSearch(q,DEFAULT_SETTINGS,{preset:image?"images":"agent"},registry)!.score;
  it("keeps a plural, a mixed-script phrase and a sunset synonym, rejects namesakes", () => {
    expect(score("red pandas")(row("Red panda"))).toBeGreaterThan(0);
    expect(score("如何安装Python",false)(row("Python安装教程"))).toBeGreaterThan(0);
    expect(score("富士山 夕日")(row("富士山 夕陽"))).toBeGreaterThan(0);
    expect(score("blue whale")(row("Blue whale catfish","inaturalist"))).toBe(0);
    expect(score("Puffin")(row("William Puffin","wikicommons_images"))).toBe(0);
    expect(score("Boeing 747")(row("Boeing 737"))).toBe(0);
  });
  it("ranks an installation guide above a troubleshooting post", () => {
    const s = score("Ubuntu install guide",false);
    expect(s(row("Install Ubuntu Desktop"))).toBeGreaterThan(s(row("Ubuntu Install and boot issue")));
  });
  it("does not promote an add-on guide over the requested installation", () => {
    const s = score("如何安装Python",false);
    const moduleDocs = {...row("安装 Python 模块"), url:"https://docs.python.org/zh-cn/install/"};
    expect(s(moduleDocs)).toBeLessThan(1);
    expect(s(row("安装Python - Python教程"))).toBeGreaterThan(1);
    expect(score("安装 Python 模块",false)(moduleDocs)).toBeGreaterThan(1);
  });
  it("rejects a cookie wall returned with HTTP success", async () => {
    const transport = reply(()=>({}));
    const base = transport.request.bind(transport);
    transport.request = async req => ({...await base(req),contentType:"text/html",
      text:"<html><body><h1>Cookies must be enabled</h1><p>Enable cookies and reload this page to continue.</p></body></html>"});
    const client = await FanoutClient.create({transport});
    await expect(client.webFetch("https://example.org/article")).rejects.toThrow(/cookie challenge/);
  });
  it("selects the exact entity label ahead of a misleading alias",async()=>{
    const transport=reply(u=>{
      if (u.searchParams.get("action")==="wbsearchentities") return {search:[
        {id:"Q1",label:"Rhea",match:{text:"Saturn V"}},{id:"Q2",label:"Saturn V"}]};
      return {claims:{P18:[{mainsnak:{datavalue:{value:u.searchParams.get("entity")+".jpg"}}}]}};
    });
    const r=await new FanoutClient({transport}).webSearch("Saturn V",{...noRead,engines:"wikidata_images"});
    expect(r.results[0]?.mediaUrl).toContain("Q2.jpg");
  });
});

describe("webFetch image extraction and Page Images budgeting", () => {
  const galleryHtml = `<!doctype html>
  <html lang="en">
  <head>
    <title>Kyoto Autumn Gallery</title>
    <meta property="og:image" content="/media/hero-og.jpg" />
    <meta property="og:image:alt" content="Crimson maple leaves in Kyoto" />
  </head>
  <body>
    <nav><img src="/img/nav-logo.png" alt="Site Logo" width="120" height="40" /></nav>
    <main>
      <article>
        <h1>Kyoto Autumn Gallery</h1>
        <p>${"Autumn foliage across Kiyomizu-dera and Arashiyama draws photographers every November. ".repeat(14)}</p>
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/media/temple-lazy.jpg" alt="Kiyomizu-dera sunset" width="1200" height="800" />
        <picture>
          <source type="image/jpeg" srcset="https://cdn.example.org/w_400,q_auto/bridge.jpg 400w, https://cdn.example.org/w_1200,q_auto/bridge.jpg 1200w" />
          <img src="/media/bridge-fallback.jpg" alt="Togetsukyo Bridge" width="1200" height="750" />
        </picture>
        <img src="https://pixel.quantserve.com/pixel/p-123.gif" width="1" height="1" alt="tracker" />
        <img src="/favicon.ico" alt="favicon" />
        <img src="data:image/png;base64,AAAA" alt="inline data" />
      </article>
      <section class="thumb-grid">
        <figure>
          <img data-original="/media/bamboo-grove.webp" width="900" height="600" />
          <figcaption>Arashiyama bamboo path at dawn</figcaption>
        </figure>
      </section>
    </main>
    <footer><img src="/img/footer-badge.png" alt="Footer" width="80" height="30" /></footer>
  </body>
  </html>`;

  function htmlTransport(html: string): { transport: FetchTransport; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      transport: {
        name: "html-fixture",
        supportsRedirectHooks: true,
        async request(req) {
          calls.push(req.url);
          return {
            status: 200,
            ok: true,
            statusText: "OK",
            headers: {},
            contentType: "text/html; charset=utf-8",
            text: html,
            truncated: false,
            byteLength: html.length,
            finalUrl: req.url,
            elapsedMs: 1,
          };
        },
      },
    };
  }

  it("extracts og:image, lazy data-src/data-original, picture srcset with commas, and filters trackers/nav/placeholders", async () => {
    const { transport } = htmlTransport(galleryHtml);
    const client = await FanoutClient.create({ transport });
    const doc = await client.webFetch("https://travel.example.org/kyoto/autumn");

    const urls = (doc.images ?? []).map((im) => im.url);
    expect(urls).toEqual([
      "https://travel.example.org/media/hero-og.jpg",
      "https://travel.example.org/media/temple-lazy.jpg",
      "https://cdn.example.org/w_1200,q_auto/bridge.jpg",
      "https://travel.example.org/media/bamboo-grove.webp",
    ]);
    expect(doc.images?.find((im) => im.url.endsWith("hero-og.jpg"))).toMatchObject({
      alt: "Crimson maple leaves in Kyoto",
      source: "meta",
    });
    expect(doc.images?.find((im) => im.url.endsWith("bamboo-grove.webp"))).toMatchObject({
      alt: "Arashiyama bamboo path at dawn",
      width: 900,
      height: 600,
    });
    expect(doc.markdown).toContain("## Page Images");
    expect(doc.markdown).toContain("https://travel.example.org/media/hero-og.jpg");
    expect(doc.markdown).toContain("https://cdn.example.org/w_1200,q_auto/bridge.jpg");
    expect(doc.markdown).not.toContain("quantserve");
    expect(doc.markdown).not.toContain("favicon.ico");
    expect(doc.markdown).not.toContain("nav-logo.png");
    expect(doc.markdown).not.toContain("footer-badge.png");
  });

  it("preserves a token-budgeted Page Images block after BM25 focusQuery compression", async () => {
    const { transport } = htmlTransport(galleryHtml);
    const client = await FanoutClient.create({ transport });
    const doc = await client.webFetch("https://travel.example.org/kyoto/autumn", {
      focusQuery: "November photography schedule",
      maxOutputTokens: 260,
    });

    expect(doc.compressedMarkdown).toBeDefined();
    expect(doc.compressedMarkdown).toContain("## Page Images");
    expect(doc.compressedMarkdown).toContain("https://travel.example.org/media/hero-og.jpg");
    expect(doc.compressedTokens!).toBeLessThanOrEqual(260);
  });

  it("associates metadata captions with the right asset and ignores unusable candidates", async () => {
    const html = '<html><head><meta property="og:image" content="/first.jpg"><meta property="og:image:alt" content="Maple">' +
      '<meta property="og:image" content="/second.jpg"><meta property="og:image:alt" content="Bridge">' +
      '<meta name="twitter:image" content="/third.jpg"><meta name="twitter:image:alt" content="River"></head>' +
      '<body><main><img data-src="https://pixel.quantserve.com/a.jpg" src="/forest.jpg" alt="Forest">' +
      '<img srcset="/small.jpg 640w, /large.jpg 1200w, /bad.jpg 0w"><img src="http://127.0.0.1/x.jpg">' +
      '<img src="https://user:pass@example.org/a.jpg"><img src="javascript:bad"><img src="/pixel.gif"></main></body></html>';
    const client=await FanoutClient.create(htmlTransport(html));
    const doc=await client.webFetch("https://example.org/guide");
    expect(doc.images?.map(x=>[new URL(x.url).pathname,x.alt])).toEqual([
      ["/first.jpg","Maple"],["/second.jpg","Bridge"],["/third.jpg","River"],["/forest.jpg","Forest"],["/large.jpg",undefined]
    ]);
    expect(doc.markdown).not.toMatch(/127\.0\.0\.1|user:pass|javascript:|quantserve|pixel\.gif/);
  });
  it("prefers article photos and collapses Wikimedia thumbnail sizes without merging unrelated URLs", async () => {
    const base = "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/85/Tower.jpg/";
    const html = '<html><head><meta property="og:image" content="/Tower_logo.svg.png"></head><body><main>' +
      '<img src="' + base + '960px-Tower.jpg?x=1"><img src="' + base + '250px-Tower.jpg" alt="Tower">' +
      '<img src="/a.jpg?id=1"><img src="/a.jpg?id=2"></main></body></html>';
    const client = await FanoutClient.create(htmlTransport(html));
    const doc = await client.webFetch("https://example.org/tower");
    expect(doc.images?.map(x => x.url)).toEqual([base + "960px-Tower.jpg?x=1", "https://example.org/a.jpg?id=1",
      "https://example.org/a.jpg?id=2", "https://example.org/Tower_logo.svg.png"]);
    expect(doc.images?.[0].alt).toBe("Tower");
  });
  it("preserves real Page Images sections, skips overlong links and limits image markup", async () => {
    const html='<html><head><title>Manual</title><meta property="og:image" content="/'+ "a".repeat(600)+'.jpg"></head>'+
      '<body><article><h1>Manual</h1><p>Readers guide.</p><h2>Page Images</h2><p>Essential amber instruction.</p>'+
      '<img src="/short.jpg" alt="Temple">'+Array.from({length:35},(_,n)=>'<img src="/'+n+'.jpg">').join("")+'</article></body></html>';
    const c=await FanoutClient.create(htmlTransport(html));
    const doc=await c.webFetch("https://example.org/doc",{focusQuery:"amber",maxOutputTokens:200});
    expect(doc.compressedMarkdown).toContain("Essential amber instruction");
    expect(doc.compressedMarkdown?.match(/short\.jpg/g)).toHaveLength(1);
    expect(doc.compressedTokens!).toBeLessThanOrEqual(200);
    expect(doc.images).toHaveLength(24);
    expect(doc.markdown.match(/\.jpg/g)!.length).toBeLessThanOrEqual(12);
  });
  it("keeps raw table fallback from reintroducing disabled images", async () => {
    const c=await FanoutClient.create(htmlTransport("<html><body><table><tr><th>Data</th><td><picture><source srcset='/hidden.jpg'><img src='/leak.jpg'></picture>Text</td></tr></table></body></html>"));
    const doc=await c.webFetch("https://example.org/doc",{includeImages:false});
    expect(doc.markdown).toContain("Text");
    expect(doc.markdown).not.toMatch(/\.jpg|<img|<source/i);
    expect(doc.images).toBeUndefined();
  });
  it("supports include_images: false via tool dispatch and isolates cache from includeImages: true", async () => {
    const { transport, calls } = htmlTransport(galleryHtml);
    const client = await FanoutClient.create({ transport });

    const withImages = await dispatchFanoutToolCall(client, "web_fetch", {
      url: "https://travel.example.org/kyoto/autumn",
      include_images: true,
    });
    expect(withImages).toContain("https://travel.example.org/media/hero-og.jpg");

    const withoutImages = await dispatchFanoutToolCall(client, "web_fetch", {
      url: "https://travel.example.org/kyoto/autumn",
      include_images: false,
    });
    expect(withoutImages).not.toContain("## Page Images");
    expect(withoutImages).not.toContain("hero-og.jpg");
    expect(withoutImages).not.toContain("temple-lazy.jpg");
    expect(calls).toHaveLength(2);
  });
});
