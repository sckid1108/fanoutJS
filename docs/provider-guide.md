# fanoutJS 2.0.0 search configuration

## Revision 4 behavior

Adaptive web searches prefer titles that retain compound subjects such as `object-fit` when only partial matches are available. Longer queries favor titles covering multiple subject words. Broader partial matches remain a fallback when no focused title qualifies. Results can be shorter than `maxResults`. Check `confidence` and `warnings` before relying on partial evidence.

Dated searches recognize common three-letter English month abbreviations. Multiple paths to the same article can collapse into one result when the publisher, descriptive URL slug and normalized heading agree. The grouping runs after live page checks and leaves local documents and image results alone.

Inspect `response.routing` and `response.engineOutcomes` for each request. A health check reports endpoint behavior for one canary query. Test a representative query and inspect the actual page or picture before drawing conclusions about relevance. Node requests identify fanoutJS by version. Rate limits, challenge pages and empty results vary by source.

An explicit allowlist wins over adaptive routing. Incompatible presets and categories fail before dispatch. Signed values such as `-12V` and flags such as `-O3` remain part of the subject. A standalone exclusion such as `-car` filters matching words in the available metadata. It cannot exclude every related concept. Weak web matches carry `confidence: "partial"` and a warning. Image matching keeps subject and model constraints. Preview callbacks share a deadline and receive an abort signal.

## SafeSearch

| Extension | JavaScript | `web_search` | Behavior |
|---|---|---|---|
| Provider default | omit `safeSearch` | omit `safe_search` | Retain adapter defaults. Some adapters use conservative defaults. |
| Off | `safeSearch: false` | `safe_search: false` | Allow maturity-flagged results and send the least restrictive setting where supported. |
| Strict | `safeSearch: true` | `safe_search: true` | Skip unsupported adapters and request strict filtering from the remaining providers. |

The 18 keyless adapters with SafeSearch controls include web, image, news and video sources. Off sends explicit settings including `nsfw=0` for [Marginalia](https://about.marginalia-search.com/article/api/) and both `mature=true` and `unstable__include_sensitive_results=true` for [Openverse](https://api.openverse.org/v1/schema/?format=json). The optional Brave APIs use `safesearch=off`, Pixabay uses `safesearch=false` and both SearXNG adapters send `safesearch=0`. The Pixabay cache isolates Off from filtered responses.

An engine without a switch can still participate in Off searches. Its index, region, account rules and server-side restrictions remain outside the client's control. Off preserves relevance checks, explicit query exclusions, dead-link removal and URL protections. SafeSearch applies to discovery. Direct page reading does not classify the content of a known URL.

## Checking pages and handling outages

Adaptive web searches ask for a second provider when one source alone fills the result limit. After backups start, a full set from one provider gets up to 750 ms for corroboration within the discovery deadline. This can send a query to an additional service. Fixed provider lists are unchanged.

With deep reading enabled, adaptive web search omits HTTP 404, 410 and 451 responses, common missing-page titles, and redirects to generic landing pages with no matching subject or heading terms. It favors readable pages over temporary failures. Check `warnings` and each result's `liveFetchStatus`. Replacements come from remaining candidates without extra reads. They can be unverified. Setting `deepReadTopN: 0` disables live page checks. For an uncached check, set `forceFresh: true` and choose a positive read limit. Explicit engine searches retain removal diagnostics on the returned hits.

For shopping queries without a year, dated pages more than two calendar years old rank below comparable current or undated results. Check the actual offer and date. Documentation queries can recover a single adjacent letter swap when the corrected term appears in both the title and domain. Bing receives optimization levels without the leading minus sign on supported compiler queries. MDN can receive a narrower API topic. The returned query stays as entered.

Pin `v2.0.0+rev.4` for these changes. Provider cooldowns use valid `Retry-After` seconds or HTTP dates on blocked responses. A CAPTCHA is an access block. A client-rendered page with only a translation string for “no results” is an error. Neither proves there are no matches. Use a representative web query such as `USB connections` for web engines and a visible subject such as `red panda` for image engines.

## Keyless operation

```js
import { FanoutClient } from "@argon/fanout-js"
const client = await FanoutClient.create()
const web = await client.webSearch("Eiffel Tower opening hours", { deepReadTopN: 0 })
const pictures = await client.webSearch("Saturn V", { preset: "images", maxResults: 3 })
console.log(web.results.map(r => [r.title, r.url]))
console.log(pictures.results.map(r => [r.title, r.mediaUrl, r.thumbnailUrl, r.url]))
```

The default registry has 60 keyless adapters. The agent preset selects primary sources for general knowledge, technical questions, research, recent news, products, local information, historical subjects and direct requests for images. The images preset matches the subject against titles, preserves numeric identifiers, and skips page reading. A direct image can be unavailable or subject to a restrictive license. Use the source page to check attribution, usage rights and context.

The agent and general presets can contact Bing, Mwmbl and keyless Tavily, among other services. Queries go to third parties. Use an explicit engine list when only certain providers may see a query. Engine overrides and category filters are never broadened. Use `adaptive: false` to run the static preset list and keep a custom engine list in settings for fixed routing. The extension's Health panel shows outcomes, errors, average latency and retry times. Credentials belong in a trusted backend only.

The second wave starts when the first wave finishes without enough independent matches, or after up to 900 ms if more results are needed. Early completion uses distinct candidate URLs and limits the contribution of a single host to the web threshold. The common deadline applies to discovery. Optional deep reads run afterward. Use `deepReadTopN: 0` to measure discovery alone. The selector uses lexical and domain signals. A high score cannot certify official status or establish what the pixels show.

Reuse the client to preserve backoff. To share circuit breakers across clients, pass `{ registry: client.registry }` to another client under the same trust boundary. Doing this also shares configured provider accounts. Do not share registries across tenants. Health is process-local. Anonymous [Mwmbl](https://developer.mwmbl.org/) permits 1,000 requests per IP monthly at one per second. [Keyless Tavily](https://docs.tavily.com/documentation/keyless) can rate-limit immediately. Wiby is intended for smaller, independent sites and can be selected explicitly with `engines: "wiby"`.

## Optional accounts and hard request budgets

```js
import { FanoutClient } from "@argon/fanout-js"
import { SqliteProviderUsage } from "@argon/fanout-js/node"

const usage = new SqliteProviderUsage(process.env.FANOUT_USAGE_DB)
try {
  const client = await FanoutClient.create({
    providers: {
      usage,
      accounts: {
        exa: { key: process.env.FANOUT_EXA_KEY, monthlyLimit: 100 },
        brave: { key: process.env.FANOUT_BRAVE_KEY, monthlyLimit: 100 }
      }
    }
  })
  console.log((await client.webSearch("Porsche 911", { engines: "exa,brave_api" })).results)
  console.log(client.getStatus().providerUsage)
} finally {
  usage.close()
}
```

The Node usage store needs a Node version with `node:sqlite` enabled. Use one persistent absolute database path, in a private directory, shared across processes using the same accounts. No dependencies are installed. Other runtimes can implement the exported `UsageStore` interface with an atomic reserve operation. The API rejects keyed configuration without accounting. Zero disables an account. Failed calls, probes and cancellations after admission consume a reservation. The SQLite store enforces per-provider UTC calendar month limits across restarts. The web and image APIs share Brave's limit.

| Account | Engine ID | Default and maximum monthly calls |
|---|---|---:|
| [Brave](https://api-dashboard.search.brave.com/documentation/pricing) | `brave_api`, `brave_api_images` | 1,000 combined |
| [Exa](https://exa.ai/pricing/) | `exa` using Lite | 2,500 |
| [Tavily](https://docs.tavily.com/documentation/api-credits) | `tavily` using Basic | 1,000 |
| [Pexels](https://help.pexels.com/hc/en-us/articles/47677890260761-Is-the-Pexels-API-free-to-use) | `pexels` | 20,000 |
| [Pixabay](https://pixabay.com/api/docs/) | `pixabay` | 1,000 local policy |

These are hard request limits within the shared store. Provider billing cycles, plan inclusion, rates and usage by other applications can differ. Disable paid overages in the account and lower these caps to reflect your remaining free allowance. Provider-side hourly and per-second limits still apply. Keep credentials out of query arguments, logs, custom transports that record requests and browser bundles. Keyed adapters reject redirects. The Pixabay protocol places its key in the outbound URL, so upstream proxies must not log it.

Configured accounts can participate in backup searches. Pixabay is explicit only for human-initiated queries. Its provider response cache lasts 24 hours, even on forced refreshes, and stores search text and result metadata. Protect the database accordingly. Display each source and photographer, respect Pexels and Pixabay terms and avoid permanent hotlinks. Do not use the adapter for bulk collection. The built-in extension uses the keyless registry only.

The MCP CLI reads `FANOUT_USAGE_DB`, `FANOUT_EXA_KEY`, `FANOUT_TAVILY_KEY`, `FANOUT_BRAVE_KEY`, `FANOUT_PEXELS_KEY` and `FANOUT_PIXABAY_KEY`. For a lower cap, replace the key suffix with `_MONTHLY_LIMIT`, for example `FANOUT_EXA_MONTHLY_LIMIT=100`. Leave unused variables unset. The model cannot supply an API key, instance URL or budget via tool arguments.

## SearXNG

```js
const client = await FanoutClient.create({
  providers: { searxng: {
    endpoint: "https://search.example.org/search",
    engines: ["wiby", "mwmbl"],
    imageEngines: ["wikicommons.images", "openverse"]
  }}
})
await client.webSearch("red panda", { engines: "searxng_images" })
```

Replace the example endpoint with your own trusted [JSON-enabled instance](https://docs.searxng.org/dev/search_api.html). Use `searxng` for web searches. The equivalent CLI variables are `FANOUT_SEARXNG_URL`, `FANOUT_SEARXNG_ENGINES` and `FANOUT_SEARXNG_IMAGES`. The two optional lists are comma-separated. Omitting a list selects the instance's general or images category. The bridge uses the existing transport and private-network policy. A private deployment needs the specific trusted host allowlisted. Both bridge adapters skip strict searches, since the instance cannot guarantee upstream filter support. See [the 249-name review](searxng-review.md) before choosing providers. No SearXNG server is bundled or required.

## Reproduce the live checks

Build with `npm run build:release` and run `npm test -- --no-cache`. Then run `npm run benchmark:live -- --read`. The benchmark emits JSON to standard output and makes real, keyless requests using synthetic prompts. Use `--web` or `--images` to limit scope. The preferred-domain flag measures source selection. Inspect the page and the actual image link to assess relevance. Counts and latency depend on location, throttling, query wording and provider changes.

The keyless image adapters include [Wikidata P18](https://www.wikidata.org/wiki/Property:P18), [Commons](https://commons.wikimedia.org/), [NASA](https://images.nasa.gov/docs/images.nasa.gov_api_docs.pdf), [iNaturalist](https://api.inaturalist.org/v1/docs/), [Openverse](https://api.openverse.org/) and [Art Institute of Chicago](https://api.artic.edu/docs/). They retain available license and attribution fields. Filtering by a title or a taxon name can leave a gallery empty.
