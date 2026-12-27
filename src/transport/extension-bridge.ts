import type { FetchTransport, TransportRequest, TransportResponse } from "../types.js";

export interface ExtensionRuntimeLike {
  sendMessage(
    msg: unknown
  ): Promise<{ ok: boolean; response?: TransportResponse; error?: string }>;
}

/**
 * Internal MV3 transport adapter that delegates cross-origin `fetch()` calls
 * from internal extension views to the extension's background service worker.
 */
export class ExtensionBridgeTransport implements FetchTransport {
  public readonly name = "mv3-extension-bridge";
  private readonly runtime: ExtensionRuntimeLike;

  constructor(opts?: { runtime?: ExtensionRuntimeLike }) {
    const globalChrome = (globalThis as unknown as { chrome?: { runtime?: ExtensionRuntimeLike } })
      .chrome;
    const rt = opts?.runtime ?? globalChrome?.runtime;
    if (!rt || typeof rt.sendMessage !== "function") {
      throw new Error(
        "MV3 chrome.runtime.sendMessage is unavailable. Run inside the unpacked fanoutJS MV3 extension."
      );
    }
    this.runtime = rt;
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    const { signal, onRedirectHop, ...request } = req;
    if (onRedirectHop) throw new Error("Redirect callbacks cannot cross the extension bridge");
    signal?.throwIfAborted();
    const requestId = signal ? crypto.randomUUID() : undefined;
    const pending = this.runtime.sendMessage({ type: "FANOUT_TRANSPORT_FETCH", requestId, request });
    let cancel: (() => void) | undefined;
    const reply = await (signal ? new Promise<Awaited<typeof pending>>((resolve, reject) => {
      cancel = () => {
        reject(signal.reason ?? new Error("Request aborted"));
        void this.runtime.sendMessage({type:"FANOUT_TRANSPORT_CANCEL", requestId}).catch(() => {});
      };
      signal.addEventListener("abort", cancel, {once:true});
      if (signal.aborted) cancel();
      pending.then(resolve, reject);
    }).finally(() => {
      if (cancel) signal.removeEventListener("abort", cancel);
    }) : pending);

    if (!reply || !reply.ok || !reply.response) {
      throw new Error(reply?.error ?? "MV3 extension transport fetch failed");
    }
    return reply.response;
  }
}
