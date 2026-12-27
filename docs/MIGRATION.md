# Moving from fanoutJS 1.1.6 to 2.0.0

## Installation

Use Node 22.13 or newer. For development use a supported even-numbered Node release, `npm ci`, `npm run build:release` and `npm test`. Git installs need lifecycle scripts. For production with scripts disabled use the compiled archive.

~~~sh
npm install https://github.com/sckid1108/fanoutJS/releases/download/v2.0.0/argon-fanout-js-2.0.0.tgz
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
