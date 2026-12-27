import { expect, it } from "vitest";
import { DOMParser } from "linkedom";
import { createBackgroundMessageHandler } from "../extension/background.js";
import { ExtensionBridgeTransport, FanoutClient, IsomorphicDomParser } from "../src/index.js";
import type { FetchTransport } from "../src/types.js";

const page = "https://museum.example.org/collection";
const asset = (id: string) => "https://cdn.example.org/" + id + ".jpg";
const response = (text: string) => ({ ok: true, status: 200, statusText: "OK", finalUrl: page,
  headers: {}, contentType: "text/html", text, truncated: false, byteLength: text.length, elapsedMs: 1 });
const bing = (rows: string[][]) => '<html><body><div id="b_content">' +
  rows.map(([t, id, purl = page]) => '<a class="iusc" m=\'' +
    JSON.stringify({ t, purl, murl: asset(id), turl: asset(id+"-tn") }) + "'></a>").join("") +
  "</div></body></html>";
function clientFor(body: (url: string) => string) {
  return new FanoutClient({
    dom: new IsomorphicDomParser(DOMParser as unknown as typeof globalThis.DOMParser),
    transport: {name:"fixture", request:async req => ({ ...response(body(req.url)), finalUrl:req.url }) }
  });
}
const search = { engines: "bing_images", deepReadTopN: 0, maxPerEngine: 5 };

it("keeps separate photos, labels, thumbnails and attribution on one referring page", async () => {
  const client = clientFor(() => bing([["Moon", "moon"], ["Saturn V launch", "rocket"]]));
  const { results } = await client.webSearch("Saturn V", search);
  expect(results.map(r => [r.title,r.mediaUrl,r.thumbnailUrl,r.url])).toEqual([
    ["Saturn V launch", asset("rocket"), asset("rocket-tn"), page],
    ["Moon", asset("moon"), asset("moon-tn"), page]
  ]);
});
it("counts distinct Bing assets toward the provider limit", async () => {
  const client = clientFor(() => bing([["Puffin","a"],["Puffin","a"],["Puffin","b"]]));
  const result = await client.webSearch("Puffin", { ...search, maxPerEngine: 2, maxResults: 2 });
  expect(result.results.map(h => h.mediaUrl)).toEqual([asset("a"),asset("b")]);
});
it("scores the whole candidate pool and does not match V in visible", async () => {
  const client = clientFor(() => bing([["Saturn visible at night","planet",page+"/1"],
    ["Moon","moon",page+"/2"],["Saturn V launch vehicle","rocket",page+"/3"]]));
  for (const maxResults of [1,2]) {
    const result = await client.webSearch("Saturn V", { ...search, maxResults });
    expect(result.results[0].mediaUrl).toBe(asset("rocket"));
  }
});
it.each([
  ["qwant_images", '<figure><a href="'+page+'"><img alt="Rocket" src="'+asset("tn")+'"></a></figure>'],
  ["google_images", '<div data-ri="1"><a href="https://www.google.com/imgres?imgurl='+encodeURIComponent(asset("original"))+
    '&amp;imgrefurl='+encodeURIComponent(page)+'"><img alt="Rocket" src="'+asset("tn")+'"></a></div>']
])("extracts a usable thumbnail and alt from %s", async (engines, markup) => {
  const client = clientFor(() => "<html><body>"+markup+"</body></html>");
  const result = await client.webSearch("Rocket", { engines, deepReadTopN: 0 });
  expect(result.results[0]).toMatchObject({title:"Rocket",url:page,thumbnailUrl:asset("tn")});
  if (engines === "google_images") expect(result.results[0].mediaUrl).toBe(asset("original"));
});
it("preserves the requested market, query and strict filter together", async () => {
  const urls: URL[] = [];
  const client = clientFor(url => {
    urls.push(new URL(url));
    return bing([["שמש", "sun"]]);
  });
  await client.webSearch("שמש", {...search, language:"he-IL", safeSearch:true});
  expect(Object.fromEntries(urls[0].searchParams)).toMatchObject({q:"שמש", mkt:"he-IL", setlang:"he", adlt:"strict"});
});
it("does not invent matching titles for uncaptioned photos", async () => {
  const client = clientFor(() => JSON.stringify({results:[{links:{html:page},urls:{regular:asset("unknown")}}]}));
  const { results } = await client.webSearch("Saturn V", {engines:"unsplash",deepReadTopN:0});
  expect(results[0].title).not.toContain("Saturn V");
});
it("distinguishes an unavailable provider from a successful empty refresh", async () => {
  let payload = {results:[{links:{html:page},urls:{regular:asset("rocket")},alt_description:"Saturn V"}]} as unknown;
  const client = clientFor(() => JSON.stringify(payload));
  const read = (forceFresh=false) => client.webSearch("Saturn V", {engines:"unsplash",deepReadTopN:0,forceFresh});
  expect((await read()).results).toHaveLength(1);
  payload = { errors:["unavailable"] };
  expect((await read(true)).engineOutcomes[0].ok).toBe(false);
  expect((await read()).fromCache).toBe(true);
  payload = {results:[]};
  expect((await read(true)).engineOutcomes[0].ok).toBe(true);
  expect((await read()).fromCache).toBe(false);
});
it("never reuses a red car for a blue one, but still caches exact matches",async()=>{
  let calls=0;
  const client=clientFor(url=>{
    calls++;
    const q=new URL(url).searchParams.get("q")!;
    return bing([[q, q.split(" ").at(-1)!]]);
  });
  const q="front view classic vintage sports car convertible studio photograph ";
  await client.webSearch(q+"red",search);
  expect((await client.webSearch(q+"blue",search)).results[0].mediaUrl).toBe(asset("blue"));
  expect((await client.webSearch(q+"blue",search)).fromCache).toBe(true);
  expect(calls).toBe(2);
});
it("cancels only the intended background fetch across JSON serialization",async()=>{
  const seen:AbortSignal[]=[];
  const transport:FetchTransport={name:"fixture",request:async req=>{
    seen.push(req.signal!);
    return new Promise((resolve,reject)=>{
      req.signal?.addEventListener("abort",()=>reject(new Error("cancelled")));
      if (seen.length===2) resolve(response("second"));
    });
  }};
  const ext={runtime:{id:"test",getURL:(s:string)=>s,sendMessage:async()=>({}),onMessage:{addListener(){}}}};
  const handle=createBackgroundMessageHandler(ext,transport);
  const bridge=new ExtensionBridgeTransport({runtime:{sendMessage:msg=>new Promise(resolve=>{
    handle(JSON.parse(JSON.stringify(msg)),{id:"test"},x=>resolve(x as {ok:boolean}));
  })}});
  const ctrl=new AbortController();
  const first=bridge.request({url:page,signal:ctrl.signal});
  const second=bridge.request({url:page,signal:new AbortController().signal});
  expect(seen).toHaveLength(2);
  ctrl.abort();
  await expect(first).rejects.toThrow(/cancel|abort/i);
  expect(seen[0].aborted).toBe(true);
  expect((await second).text).toBe("second");
  expect(seen[1].aborted).toBe(false);
  await expect(bridge.request({url:page,onRedirectHop(){}})).rejects.toThrow(/redirect/i);
});
