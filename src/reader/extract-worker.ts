import { parentPort, workerData } from "node:worker_threads";
import { IsomorphicDomParser } from "./dom-parser.js";
import { UnsupportedMediaTypeError, extractDocumentFromTransportResponse } from "./web-fetch.js";

const [response, url, finalUrl, options] = workerData;
try {
  const dom = await IsomorphicDomParser.create();
  const doc = extractDocumentFromTransportResponse(response, url, finalUrl, { dom }, options);
  parentPort!.postMessage({ doc });
} catch (error) {
  if (!(error instanceof Error)) throw error;
  parentPort!.postMessage({ error: {
    name: error.name, message: error.message,
    ...(error instanceof UnsupportedMediaTypeError && { contentType: error.contentType, url: error.url })
  } });
}
