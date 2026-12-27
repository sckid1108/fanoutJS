/** Base class for typed reader, network and provider failures. */
export class FanoutError extends Error {}

export class HttpError extends FanoutError {
  override readonly name = "HttpError";
  constructor(readonly status: number, readonly url: string, statusText: string) {
    super("HTTP " + status + " " + statusText + " fetching " + url);
  }
}

export class RedirectNotFollowedError extends FanoutError {
  override readonly name = "RedirectNotFollowedError";
  constructor(readonly url: string) {
    super("Redirect destination cannot be verified by this browser for " + url);
  }
}
