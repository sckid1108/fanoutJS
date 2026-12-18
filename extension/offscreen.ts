import {
  FanoutClient,
  IsomorphicDomParser,
  MemoryCacheStore,
  NativeFetchTransport,
} from "../src/index.js";
import type { WebFetchOptions, WebSearchOptions } from "../src/types.js";

const client = new FanoutClient({
  transport: new NativeFetchTransport(),
  dom: new IsomorphicDomParser(),
  cache: new MemoryCacheStore(),
});

const extChrome = (
  globalThis as unknown as {
    chrome: {
      runtime: {
        onMessage: {
          addListener(
            cb: (
              msg: Record<string, unknown>,
              sender: unknown,
              sendResponse: (resp: unknown) => void
            ) => boolean | void
          ): void;
        };
      };
    };
  }
).chrome;

extChrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "OFFSCREEN_WEB_SEARCH") {
    void client
      .webSearch(String(msg.query ?? ""), msg.options as WebSearchOptions | undefined)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    return true;
  }

  if (msg.type === "OFFSCREEN_WEB_FETCH") {
    void client
      .webFetch(String(msg.url ?? ""), msg.options as WebFetchOptions | undefined)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      );
    return true;
  }
});
