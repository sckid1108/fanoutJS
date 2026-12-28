# Upgrading to fanoutJS 2.0.0

## Revision 4

Install the `v2.0.0+rev.4` Git tag or its assets to update an existing 2.0.0 installation. All 2.0.0 builds return `FANOUT_VERSION === "2.0.0"`. For a Git dependency, use `github:sckid1108/fanoutJS#v2.0.0+rev.4` and refresh the consuming project's lockfile when upgrading.

To update the unpacked extension, extract the revision 4 ZIP into a separate folder and load that folder. The filename is shared across revisions, so check the release tag before downloading.

- Search cache keys use `v2r4` to avoid replaying earlier rankings. No manual cache purge or new API keys are needed. Clients should handle fewer web results than the requested limit and keep the partial-match warning visible.
- HTML image extraction now defaults to **on**. If your existing `settings.yml` has `reader.include_images: false`, that explicit setting still wins. Keep it for text-only applications or use `includeImages: false` per fetch. Review remote image loading before rendering Markdown.
- Use `safeSearch: false` or `safe_search: false` for Off. An omitted setting preserves default behavior. The extension has a separate Off choice. Providers may enforce restrictions.
- No API keys or index rebuild are required. Earlier search and page caches may miss once as the new cache keys take effect.
- Review provider scope if you restrict where queries can go. Adaptive web searches can query a second source even when a single provider supplies enough links. Keep an explicit allowlist for restricted deployments.
- A deep read can remove a dead link and promote a result that has no `liveFetchStatus`. Check the status of each hit instead of assuming that the first N were all read. Use `forceFresh: true` with a positive `deepReadTopN` for a fresh check.
- A script-only search page can now report an error where previous versions reported zero hits. Handle `blocked` and `error` separately from `empty` in health dashboards.

## Existing 2.0.0 integrations

- The Node factory loads the parser from `dist/reader/dom-runtime.js`. For a bundled Node app, keep the deployed distribution intact and point `readerWorkerUrl` at its trusted local `dist/reader/extract-worker.js` as a file URL. The status flag indicates configuration, not a successful startup check. Browsers and TinyJS use the bounded inline path.
- Stored snapshots are restored in full, even when they exceed the current document or byte limits. Only restore trusted snapshots. Back up the original, remove unnecessary entries or raise the configured limits before growing the index. A failed restore leaves the existing index unchanged. Catch `IndexCapacityError` when adding documents.
- The search response carries `routing` with primary, backup, attempted and successful providers. Concurrent requests should use their own response. A cache hit describes the discovery that populated the entry. `getStatus().lastSearch` remains client-local.
- A preset or category incompatible with the configured allowlist throws before contacting providers. An active allowlist with adaptive routing requested produces a warning. Preview verification runs in batches of up to three under the remaining discovery budget. Observe its abort signal in your callback.
- Search grouping can combine default-port HTTP and HTTPS URLs. Fetch, crawl, invalidation and local document keys keep the scheme. The optional paraphrase setting, `/compat` and both MCP framing modes remain available throughout this revision.

## Installation

Use Node 22.13 or newer. For development use a supported even-numbered Node release, `npm ci`, `npm run build:release` and `npm test`. Git installs need lifecycle scripts. For production with scripts disabled use the compiled archive.

~~~sh
npm install --ignore-scripts https://github.com/sckid1108/fanoutJS/releases/download/v2.0.0%2Brev.4/argon-fanout-js-2.0.0.tgz
~~~

The Node reader lazily loads `dist/reader/dom-runtime.js`. Linkedom is now a build dependency. This preserves the tested htmlparser2 and domutils versions in downstream installs. See `dist/reader/THIRD_PARTY.txt`. Ship the entire dist directory including the extraction worker.

## API changes

- Use `@argon/fanout-js` for the supported client, settings, tools, types, stores, errors and registry. Move legacy helper imports to `@argon/fanout-js/compat`. The `/node` and `/mcp` paths remain available.
- Create a Node client with `await FanoutClient.create()`. Browsers and extension pages can use `new FanoutClient()` with their native DOM. The offscreen message endpoints were removed. The legacy transport bridge cannot carry redirect hooks.
- Pass partial nested settings directly. Custom adapters can set `id: "my_catalog"`. Use `client.withTransport(t)` for per-request cancellation or accounting. It shares storage, robots policy, registry and statistics. Keep tenants isolated.
- Typed network, policy and media errors extend `FanoutError`. Branch on `HttpError.status` and `.url`. A `RedirectNotFollowedError` means the browser could not inspect the redirect. Keep cached pages on that error.
- Custom transports must honor `signal` and await `onRedirectHop` before the next request. Keyed adapters require `supportsRedirectHooks: true`. Keep keys and callbacks inside a trusted backend.

## Routing, storage and tools

- Adaptive routing is enabled for agent, general and image searches. Use `adaptive: false` for static presets. Explicit settings engine lists constrain requests even if equal to a default list. Omit the list to enable automatic routing. Inspect `client.getStatus().lastSearch` for attempted and successful sources.
- An exact normalized query is required for cache reuse by default. Only opt into `allowParaphraseCache: true` where approximate reuse is acceptable. Old search keys age out. Unknown queries use the current tier (six hours). Choose `freshness: "evergreen"` explicitly for seven days.
- `MemoryCacheStore` defaults to 300 entries and 32 MiB. `LocalDocumentIndex` defaults to 1,000 documents and 32 MiB. These bounds apply to stored content, not total process memory. An over-capacity explicit insertion throws. Automatic publication may skip it.
- Use `--config /trusted/settings.yml` to configure the MCP server. The current directory no longer implicitly supplies configuration. The standalone `--check-config` command can still validate a local file.
- `web_search` accepts `max_results`, `language`, `safe_search` and `deep_read`. Unfocused `web_fetch` output defaults to 8,000 tokens. Set `max_output_tokens` explicitly where necessary.

## Checking relevance

Run `npm run benchmark:live -- --read` for 30 public web queries and 44 image queries. This sends queries to external services. Use `--web` or `--images` to limit scope. Inspect the source and preview fields. A strong lexical match cannot establish that a link is reachable, an image depicts the intended object, or an answer is accurate. Optional `verifyPreview(url, signal)` runs on shortlisted images and must enforce host policy, deadlines and byte limits. It can return false to skip unavailable previews.
