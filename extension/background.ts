import { NativeFetchTransport } from "../src/transport/fetch-transport.js";
import type {
  FetchTransport,
  TransportRequest,
  WebFetchOptions,
  WebSearchOptions,
} from "../src/types.js";

interface MessageSender {
  id?: string;
  url?: string;
}

interface ChromeApi {
  action?: { onClicked: { addListener(cb: () => void): void } };
  tabs?: { create(opts: { url: string }): Promise<unknown> };
  runtime: {
    id?: string;
    getURL(path: string): string;
    sendMessage(msg: unknown): Promise<unknown>;
    onMessage: {
      addListener(
        cb: (
          msg: Record<string, unknown>,
          sender: MessageSender,
          sendResponse: (resp: unknown) => void
        ) => boolean | void
      ): void;
    };
  };
  offscreen?: {
    hasDocument?(): Promise<boolean>;
    createDocument(opts: {
      url: string;
      reasons: string[];
      justification: string;
    }): Promise<void>;
  };
}

export function isAuthorizedInternalSender(
  sender: MessageSender | undefined,
  ownExtensionId: string | undefined
): boolean {
  if (!sender || !ownExtensionId || sender.id !== ownExtensionId) {
    return false;
  }
  if (sender.url && !sender.url.startsWith(`chrome-extension://${ownExtensionId}/`)) {
    return false;
  }
  return true;
}

function assertHttpOrHttpsUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Target URL must be a non-empty http/https URL.");
  }
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}"; only http/https allowed.`);
  }
  return parsed.href;
}

export function createBackgroundMessageHandler(
  extChrome: ChromeApi,
  transport: FetchTransport = new NativeFetchTransport()
) {
  let creatingOffscreen: Promise<void> | null = null;
  const requests = new Map<string, AbortController>();

  async function ensureOffscreenDocument(): Promise<void> {
    if (!extChrome.offscreen) return;
    if (extChrome.offscreen.hasDocument && (await extChrome.offscreen.hasDocument())) {
      return;
    }
    if (!creatingOffscreen) {
      creatingOffscreen = extChrome.offscreen
        .createDocument({
          url: "offscreen.html",
          reasons: ["DOM_PARSER"],
          justification:
            "Parse fetched HTML/XML via native Blink DOMParser, @mozilla/readability, and turndown.",
        })
        .catch(() => {
          // Ignore if document already exists
        })
        .finally(() => {
          creatingOffscreen = null;
        });
    }
    await creatingOffscreen;
  }

  return function handleIncomingMessage(
    msg: Record<string, unknown>,
    sender: MessageSender,
    sendResponse: (resp: unknown) => void
  ): boolean | void {
    if (!msg || typeof msg.type !== "string") return;

    if (!isAuthorizedInternalSender(sender, extChrome.runtime.id)) {
      sendResponse({ ok: false, error: "Unauthorized sender: internal extension contexts only." });
      return false;
    }

    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    if (msg.type === "FANOUT_TRANSPORT_CANCEL") {
      requests.get(requestId)?.abort();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "FANOUT_TRANSPORT_FETCH") {
      if (requests.has(requestId)) {
        sendResponse({ ok: false, error: "Duplicate request" });
        return false;
      }
      try {
        const req = msg.request as TransportRequest | undefined;
        assertHttpOrHttpsUrl(req?.url);
        const controller = new AbortController();
        if (requestId) requests.set(requestId, controller);
        void transport
          .request({ ...req!, signal: controller.signal })
          .then((response) => sendResponse({ ok: true, response }))
          .catch((err) =>
            sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
          )
          .finally(() => requests.delete(requestId));
        return true;
      } catch (err) {
        requests.delete(requestId);
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        return false;
      }
    }

    if (msg.type === "FANOUT_WEB_SEARCH" || msg.type === "FANOUT_WEB_FETCH") {
      if (msg.type === "FANOUT_WEB_FETCH") {
        try {
          assertHttpOrHttpsUrl(msg.url);
        } catch (err) {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
          return false;
        }
      }
      void (async () => {
        try {
          await ensureOffscreenDocument();
          const forwarded = await extChrome.runtime.sendMessage({
            ...msg,
            type:
              msg.type === "FANOUT_WEB_SEARCH" ? "OFFSCREEN_WEB_SEARCH" : "OFFSCREEN_WEB_FETCH",
            options: msg.options as WebSearchOptions | WebFetchOptions | undefined,
          });
          sendResponse(forwarded);
        } catch (err) {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      })();
      return true;
    }
  };
}

const maybeChrome = (globalThis as unknown as { chrome?: ChromeApi }).chrome;
if (maybeChrome?.runtime?.onMessage) {
  maybeChrome.action?.onClicked.addListener(() => {
    const url = maybeChrome.runtime.getURL("app.html");
    void maybeChrome.tabs?.create({ url });
  });
  maybeChrome.runtime.onMessage.addListener(createBackgroundMessageHandler(maybeChrome));
}
