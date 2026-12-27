import { describe, expect, it, vi } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  DEFAULT_SETTINGS, EngineRegistry, FanoutClient, FanoutError, IndexCapacityError,
  LocalDocumentIndex, NativeFetchTransport, UnsupportedMediaTypeError,
  type EngineDefinition, type FetchTransport, type RawEngineHit,
} from "../src/public.js";
import { fuseResultsWithRrf, htmlToCleanMarkdown } from "../src/index.js";
import { outdatedOffer, planSearch } from "../src/engines/routing.js";
import { htmlComplexityExceeded } from "../src/reader/readability-extract.js";
import { stemToken } from "../src/ranker/bm25.js";

const url = "https://example.org/article";
const hit = (title: string, engine="fixture", rank=1): RawEngineHit =>
  ({title, engine, url:url+rank, snippet:"",category:"general",rank});
function page(text:string): FetchTransport {
  return {name:"fixture",supportsRedirectHooks:true,async request(req){
    return {ok:true,status:200,statusText:"OK",headers:{},text,contentType:"text/html",
      byteLength:text.length,truncated:false,elapsedMs:1,finalUrl:req.url};
  }};
}
const adapter: EngineDefinition = {
  id:"fixture",label:"Images",kind:"open_api",weight:1,requiresKey:false,
  categories:["images"],agentSafe:true,supportsSafeSearch:true,
  async search(q){return [1,2,3].map(n=>({...hit(q,"fixture",n),category:"images" as const,mediaUrl:url+n+".jpg"}));}
};
const score=(query:string, title:string, image=false)=>planSearch(query,DEFAULT_SETTINGS,
  {preset:image?"images":"agent"},new EngineRegistry())!.score(hit(title));

describe("Reader and crawler boundaries",()=>{
  it("keeps optional end tags and script comparisons, limits real nesting",async()=>{
    const html="<html><head><title>Guide</title><script>"+"if(i<n){a>b;}".repeat(240)+
      "</script></head><body><article><h1>Navigation</h1>"+"<p>Read this sentence for details. ".repeat(220)+
      "<p><a href='/manual'>Manual</a></article></body></html>";
    expect(htmlComplexityExceeded(html)).toBe(false);
    const c=await FanoutClient.create({transport:page(html)});
    const doc=await c.webFetch(url);
    expect(doc.title).toBe("Guide");
    expect(doc.truncated).toBe(false);
    expect(doc.markdown).toContain("https://example.org/manual");
    const heavy="<title>Nested</title>"+"<div>".repeat(185)+"<a href='/b'>b</a>"+"</div>".repeat(185);
    const guarded=c.withTransport(page(heavy));
    const parse=vi.spyOn(guarded.dom,"parseHtml");
    const map=await guarded.webMap(url,{includeSitemap:false});
    expect(map.links).toEqual([]);
    expect(map.warnings?.join()).toMatch(/complexity/);
    expect(parse).not.toHaveBeenCalled();
    expect(await guarded.webFetch(url+"/nested")).toMatchObject({title:"Nested",truncated:true});
    expect(htmlComplexityExceeded("<article><custom-element")).toBe(false);
  });
  it("retains the public error class and fields in a configured worker",async()=>{
    const readerWorkerUrl=pathToFileURL(resolve("dist/reader/extract-worker.js"));
    const transport=page("\x00\x01\x02".repeat(34000));
    const client=await FanoutClient.create({readerWorkerUrl,transport});
    expect(client.getStatus().readerWorkerAvailable).toBe(true);
    const result=await client.withTransport(transport).webFetch(url).catch(e=>e);
    expect(result).toBeInstanceOf(UnsupportedMediaTypeError);
    expect(result.url).toBe(url);
    expect(result.contentType).toMatch(/html/);
  });
  it("returns a caught timeout for a late worker and lets the next read succeed",async()=>{
    const readerWorkerUrl=pathToFileURL(resolve("dist/reader/extract-worker.js"));
    const client=await FanoutClient.create({readerWorkerUrl,transport:page("<p>Reader test</p>"+" ".repeat(100000))});
    await expect(client.webFetch(url,{timeoutMs:1})).rejects.toThrow(/time/i);
    const next=await client.webFetch(url+"/next");
    expect(next.markdown).toContain("Reader test");
  });
  it("validates map and crawl numeric inputs before transport",async()=>{
    const transport=page("empty");
    const spy=vi.spyOn(transport,"request");
    const c=new FanoutClient({transport});
    for (const options of [{maxPages:NaN},{maxDurationMs:Infinity},{maxDepth:-1},
      {maxAttempts:0},{maxQueueSize:-4},{concurrency:1.2}]) {
      await expect(c.webCrawl(url,options)).rejects.toThrow(/Invalid setting/);
    }
    await expect(c.webMap(url,{maxLinks:NaN})).rejects.toThrow(/maxLinks/);
    await expect(c.webMap(url,{timeoutMs:Infinity})).rejects.toThrow(/timeoutMs/);
    expect(spy).not.toHaveBeenCalled();
  });
  it("decodes XML declarations but preserves explicit HTTP charset priority",async()=>{
    const bytes=new Uint8Array([...new TextEncoder().encode('<?xml version="1.0" encoding="windows-1251"?><rss>'),0xcf,0xf0,0xe8,0xe2,0xe5,0xf2]);
    const decode=async(type:string)=>(await new NativeFetchTransport(async()=>new Response(bytes,
      {headers:{"content-type":type}})).request({url})).text;
    expect(await decode("application/rss+xml")).toContain("Привет");
    expect(await decode("application/rss+xml; charset=windows-1252")).not.toContain("Привет");
  });
  it("keeps row headers as HTML and real column headers as Markdown",async()=>{
    const {dom}=await FanoutClient.create();
    const table=(body:string)=>htmlToCleanMarkdown("<table>"+body+"</table>",{},dom);
    expect(table("<tr><td>A</td><td>1</td></tr><tr><th>B</th><td>2</td></tr>")).toContain("<th>B</th>");
    expect(table("<tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr>")).toContain("| --- | --- |");
  });
});

describe("Search, previews and persistence",()=>{
  it("distinguishes compiler flags, component families, signs and exclusions",()=>{
    expect(score("gcc -O3 vs -O2","gcc -O3 vs -O2")).toBeGreaterThan(1);
    expect(score("LM7912 -12V regulator pinout","LM7912CT -12V Voltage Regulator Pinout")).toBeGreaterThan(1);
    expect(score("temperature -40","temperature -40")).toBeGreaterThan(1);
    expect(score("jaguar -car","Jaguar car")).toBe(0);
    expect(score("jaguar -car","Jaguar habitat")).toBeGreaterThan(1);
    expect(score("Boeing 747","Boeing 737")).toBe(0);
  });
  it("retains weak web evidence separately without weakening picture matching",()=>{
    expect(score("pyhton tutorial","The Python Tutorial")).toBeGreaterThan(0);
    expect(score("pyhton tutorial","The Python Tutorial")).toBeLessThan(1);
    expect(score("pyhton tutorial","The Python Tutorial",true)).toBe(0);
    expect(score("5 best headphones","Best headphones")).toBeGreaterThan(1);
    expect(score("red panda","city bus")).toBe(0);
  });
  it("prefers exact headings over off-site copies and longer brand titles",()=>{
    const plan=planSearch("jaguar -car",DEFAULT_SETTINGS,{},new EngineRegistry())!;
    const topic={...hit("Jaguar — Wikipedia"),url:"https://en.wikipedia.org/wiki/Jaguar"};
    expect(plan.score(topic)).toBeGreaterThan(plan.score({...hit("Jaguar Models"),url:"https://jaguar.com/"}));
    expect(plan.score(topic)).toBeGreaterThan(plan.score({...topic,url:"https://example.edu/copy"}));
  });
  it("recognizes web topic variants without loosening the image subject",()=>{
    expect(score("Mount Fuji hiking trails","Mount Fuji hikes and trails")).toBeGreaterThan(1);
    expect(score("Mount Fuji hiking trails","Mount Fuji hikes and trails",true)).toBe(0);
    expect(score("USB connections","USB connector types explained")).toBeGreaterThan(2);
    expect(score("USB connections","USB price")).toBeLessThan(1);
    expect(score("Mount Fuji hiking trails","Mount Fuji hiking trails closed for summer 2020")).toBe(0);
    expect(score("Mount Fuji hiking trails 2020","Mount Fuji hiking trails closed for summer 2020")).toBeGreaterThan(1);
    expect(score("jaguar -car","Jaguar SUV models")).toBe(0);
    expect(score("5 best laptops","The 5 best laptops")).toBeGreaterThan(score("5 best laptops","The 4 best laptops"));
    const plan=planSearch("fix bsod",DEFAULT_SETTINGS,{},new EngineRegistry())!;
    const entry=hit("How to fix BSOD errors");
    expect(plan.score({...entry,url:"https://example.org/2019/10/"})).toBe(0);
    expect(plan.score({...entry,url:"https://example.org/2019/10/fix-bsod/"})).toBeGreaterThan(1);
  });
  it("discounts dated shopping advice only when the shopper did not request that period",()=>{
    expect(outdatedOffer("купить ноутбук","2011-06-13 08:53:11")).toBe(true);
    expect(outdatedOffer("buy laptop 2011","2011-06-13")).toBe(false);
    expect(outdatedOffer("laptop teardown","2011-06-13")).toBe(false);
    expect(outdatedOffer("laptop prices","unknown")).toBe(false);
  });
  it("requires title and domain evidence for transposed documentation terms",()=>{
    const plan=planSearch("pyhton tutorial",DEFAULT_SETTINGS,{},new EngineRegistry())!;
    const correct={...hit("The Python Tutorial"),url:"https://docs.python.org/3/tutorial/"};
    expect(plan.score(correct)).toBeGreaterThan(plan.score(hit("Pyhton programming tutorials")));
    expect(plan.score({...correct,url:"https://example.org/python/"})).toBeLessThan(1);
    expect(plan.score({...correct,title:"The Rust Tutorial"})).toBeLessThan(1);
    expect(score("jaguar -car","Build a Jaguar vehicle")).toBe(0);
  });
  it("matches plurals consistently in the index and routing",()=>{
    for (const word of ["function","bearing","setting","connection","string","movie","speed"]) {
      expect(stemToken(word+"s")).toEqual(stemToken(word));
    }
    const db=new LocalDocumentIndex();
    db.indexDocument({id:"one",title:"Example",markdown:"function"});
    expect(db.search("functions").results[0]?.id).toBe("one");
  });
  it("fuses HTTP and HTTPS hits but never invents a secure display URL",()=>{
    const plain={...hit("manual","a"),url:"http://example.org/a"};
    const secure={...hit("manual","b"),url:"https://example.org/a"};
    expect(fuseResultsWithRrf([plain])[0].url).toBe(plain.url);
    expect(fuseResultsWithRrf([plain,secure])).toMatchObject([{url:secure.url,engines:["a","b"]}]);
    const db=new LocalDocumentIndex();
    for (const h of [plain,secure]) db.indexDocument({url:h.url,title:h.title,markdown:h.engine});
    expect(db.size).toBe(2);
  });
  it("prevents silent allowlist conflicts and returns independent routing diagnostics",async()=>{
    const c=new FanoutClient({settings:{engines:["fixture"]},extraEngines:[adapter]});
    await expect(c.webSearch("query",{preset:"news"})).rejects.toThrow(/No configured engines/);
    await expect(c.webSearch("query",{categories:"news"})).rejects.toThrow(/No configured engines/);
    const r=await c.webSearch("query",{deepReadTopN:0,adaptive:true});
    expect(r.routing?.successful).toEqual(["fixture"]);
    expect(r.warnings?.join()).toMatch(/Adaptive routing/);
    r.routing!.successful.length=0;
    expect(c.getStatus().lastSearch?.successful).toEqual(["fixture"]);
  });
  it("bounds hanging checks, cancels outstanding work and retains rank order",async()=>{
    const c=new FanoutClient({extraEngines:[adapter]});
    let pending:AbortSignal|undefined;
    const result=await c.webSearch("Castle",{engines:"fixture",deepReadTopN:0,timeoutMs:150,
      verifyPreview:async (u,signal)=>{
        if(u.endsWith("1.jpg")){pending=signal;return new Promise<boolean>(()=>{});}
        if(u.endsWith("2.jpg"))await new Promise(resolve=>setTimeout(resolve,5));
        return true;
      }});
    expect(result.results.map(x=>x.mediaUrl)).toEqual([url+"2.jpg",url+"3.jpg"]);
    expect(pending?.aborted).toBe(true);
  },2000);
  it("restores oversized snapshots, permits shrinking and refuses further growth",()=>{
    const source=new LocalDocumentIndex();
    for (const id of ["a","b"]) source.indexDocument({id,title:id,markdown:"data".repeat(200)});
    const db=LocalDocumentIndex.deserialize(source.serialize(),{maxDocuments:1,maxBytes:600});
    expect(db.size).toBe(2);
    expect(()=>db.indexDocument({id:"a",title:"a",markdown:"x".repeat(3000)})).toThrow(IndexCapacityError);
    expect(db.getDocument("a")?.markdown).toHaveLength(800);
    db.indexDocument({id:"a",title:"a",markdown:"small"});
    db.removeDocument("b");
    expect(()=>db.indexDocument({id:"c",title:"c",markdown:"data"})).toThrow(FanoutError);
    expect(db.getDocument("a")?.markdown).toBe("small");
  });
});
