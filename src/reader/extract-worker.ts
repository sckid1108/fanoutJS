import { parentPort, workerData } from "node:worker_threads";
import { IsomorphicDomParser } from "./dom-parser.js";
import { extractDocumentFromTransportResponse } from "./web-fetch.js";

const [response, url, finalUrl, options] = workerData;
const dom = await IsomorphicDomParser.create();
parentPort!.postMessage(extractDocumentFromTransportResponse(response, url, finalUrl, { dom }, options));
