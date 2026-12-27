#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ALL_ENGINE_IDS,
  ENGINE_PRESETS,
  MAX_TIMEOUT_MS,
  parseEnginesParam,
  parseSettingsYaml,
} from "../config/settings.js";
import {
  dispatchFanoutToolCall,
  FANOUT_LLM_TOOLS,
  FANOUT_VERSION,
  FanoutClient,
} from "../index.js";
import type { EnginePreset } from "../types.js";
import type { Account, ProviderOptions } from "../engines/providers.js";

// No ambient credential discovery. Only explicitly namespaced settings enable these providers.
function providerSettings() {
  const ids: string[] = [];
  const providers: ProviderOptions = { accounts:{} };
  for (const name of ["brave","exa","tavily","pexels","pixabay"] as Account[]) {
    const prefix = "FANOUT_"+name.toUpperCase();
    const key = process.env[prefix+"_KEY"];
    if (!key) continue;
    const cap = process.env[prefix+"_MONTHLY_LIMIT"];
    providers.accounts![name] = {key,monthlyLimit:cap===undefined?undefined:Number(cap)};
    if (name==="brave") ids.push("brave_api","brave_api_images");
    else ids.push(name);
  }
  const endpoint = process.env.FANOUT_SEARXNG_URL;
  if (endpoint) {
    const names=(value?:string)=>value?.split(",").map(s=>s.trim());
    providers.searxng = {endpoint, engines:names(process.env.FANOUT_SEARXNG_ENGINES),
      imageEngines:names(process.env.FANOUT_SEARXNG_IMAGES)};
    ids.push("searxng","searxng_images");
  }
  return {providers,ids};
}

async function createCliClient(settingsYaml?:string) {
  const {providers} = providerSettings();
  if (Object.keys(providers.accounts!).length) {
    const path=process.env.FANOUT_USAGE_DB;
    if (!path || path===":memory:") throw new Error("Set FANOUT_USAGE_DB to a persistent SQLite path for keyed providers");
    const { SqliteProviderUsage }=await import("../node.js");
    providers.usage=new SqliteProviderUsage(resolve(path));
  }
  return FanoutClient.create({settingsYaml,providers});
}

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const LATEST_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type RpcFramingMode = "jsonl" | "content-length";

export interface McpDispatchContext {
  signal?: AbortSignal;
  onCancelRequest?: (requestId: string | number, reason?: string) => void;
}

function isValidJsonRpcId(val: unknown): val is string | number | null {
  return (
    val === null ||
    typeof val === "string" ||
    (typeof val === "number" && Number.isFinite(val))
  );
}

/**
 * Creates a pure JSON-RPC 2.0 Model Context Protocol (MCP) message dispatcher
 * backed by an initialized `FanoutClient`:
 * - Enforces JSON-RPC 2.0 request vs notification rules (never replying to valid notifications).
 * - Negotiates only supported MCP protocol versions (Finding 18).
 * - Propagates `AbortSignal` into `dispatchFanoutToolCall` for live request cancellation (Finding 19).
 */
export function createMcpRpcDispatcher(client: FanoutClient) {
  const mcpTools = FANOUT_LLM_TOOLS.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    inputSchema: t.function.parameters,
  }));
  const supportedVersions = new Set<string>(SUPPORTED_MCP_PROTOCOL_VERSIONS);

  return async function handleJsonRpcMessage(
    rawMsg: unknown,
    ctx?: McpDispatchContext
  ): Promise<JsonRpcResponse | null> {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: expected a JSON-RPC 2.0 object." },
      };
    }

    const rec = rawMsg as Record<string, unknown>;
    const hasExplicitId = Object.prototype.hasOwnProperty.call(rec, "id") && rec.id !== undefined;
    if (hasExplicitId && !isValidJsonRpcId(rec.id)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: 'Invalid Request: "id" must be a string, finite number, or null.',
        },
      };
    }

    const id: string | number | null = hasExplicitId
      ? (rec.id as string | number | null)
      : null;

    // Require `"jsonrpc": "2.0"` per JSON-RPC 2.0 §4 (defaulting only when omitted in light in-process callers? No: validate if present != "2.0", or require "2.0")
    if (rec.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: 'Invalid Request: "jsonrpc" must be "2.0".' },
      };
    }

    const method = rec.method;
    if (typeof method !== "string" || !method.trim()) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: 'Invalid Request: missing non-empty string "method".' },
      };
    }

    if (rec.params !== undefined && (typeof rec.params !== "object" || rec.params === null)) {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: 'Invalid Request: "params" must be structured.' },
      };
    }

    // JSON-RPC 2.0 §4.1: Any valid request object without an `id` member is a Notification and MUST NOT receive a reply
    const isNotification = !hasExplicitId;

    if (method === "notifications/cancelled" || method === "$/cancelRequest") {
      const p = !Array.isArray(rec.params)
        ? (rec.params as Record<string, unknown> | undefined)
        : undefined;
      const targetId = p?.requestId ?? p?.id;
      if (typeof targetId === "string" || (typeof targetId === "number" && Number.isFinite(targetId))) {
        ctx?.onCancelRequest?.(
          targetId,
          typeof p?.reason === "string" ? p.reason : undefined
        );
      }
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method.startsWith("notifications/")) {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found as request: ${method}` },
          };
    }

    if (method === "initialize") {
      if (isNotification) return null;
      const params = !Array.isArray(rec.params)
        ? (rec.params as Record<string, unknown> | undefined)
        : undefined;
      if (rec.params !== undefined && Array.isArray(rec.params)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: expected an object." },
        };
      }
      if (
        params?.protocolVersion !== undefined &&
        typeof params.protocolVersion !== "string"
      ) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: 'Invalid params: "protocolVersion" must be a string.' },
        };
      }

      const requested = params?.protocolVersion;
      const negotiatedVersion =
        typeof requested === "string" && supportedVersions.has(requested)
          ? requested
          : LATEST_MCP_PROTOCOL_VERSION;

      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "fanout-mcp",
            version: FANOUT_VERSION,
          },
        },
      };
    }

    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: mcpTools,
        },
      };
    }

    if (method === "tools/call") {
      if (isNotification) return null;
      const params = rec.params;
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: expected an object." },
        };
      }
      const p = params as Record<string, unknown>;
      const toolName = p.name;
      if (typeof toolName !== "string" || !toolName.trim()) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: 'Invalid params: missing tool "name".' },
        };
      }
      const rawArgs = p.arguments ?? {};
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: 'Invalid params: tool "arguments" must be an object.' },
        };
      }

      try {
        const text = await dispatchFanoutToolCall(
          client,
          toolName,
          rawArgs as Record<string, unknown>,
          { signal: ctx?.signal }
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            isError: false,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Error: ${message}` }],
            isError: true,
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  };
}

export interface StdioFrameParserOptions {
  /** Maximum header block byte length for Content-Length frames (default: 8 KiB) */
  maxHeaderBytes?: number;
  /** Maximum single JSON-RPC payload byte length (default: 4 MiB) */
  maxFrameBytes?: number;
}

export type ParsedFrameEvent =
  | { kind: "frame"; rawJson: string; framing: RpcFramingMode }
  | { kind: "error"; code: number; message: string; framing: RpcFramingMode };

class FifoQueue<T> {
  private items: T[] = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) {
      return undefined;
    }
    const item = this.items[this.head];
    this.items[this.head] = undefined as unknown as T;
    this.head += 1;
    if (this.head >= 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    } else if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    }
    return item;
  }

  clear(): void {
    this.items.length = 0;
    this.head = 0;
  }

  forEach(fn: (item: T) => void): void {
    for (let i = this.head; i < this.items.length; i++) {
      fn(this.items[i]);
    }
  }

  removeMatching(predicate: (item: T) => boolean, onRemove?: (item: T) => void): void {
    if (this.head >= this.items.length) return;
    let writeIdx = this.head;
    for (let readIdx = this.head; readIdx < this.items.length; readIdx++) {
      const item = this.items[readIdx];
      if (predicate(item)) {
        onRemove?.(item);
      } else {
        if (writeIdx !== readIdx) {
          this.items[writeIdx] = item;
        }
        writeIdx += 1;
      }
    }
    this.items.length = writeIdx;
    if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    }
  }
}

export interface ExtractedImmediateCancel {
  rawCancelRecord: Record<string, unknown>;
  targetId?: string | number;
  droppedBufferedRequest: boolean;
}

/**
 * Bounded incremental frame parser supporting both newline-delimited JSON-RPC (`jsonl`)
 * and `Content-Length: <bytes>\r\n\r\n` LSP/MCP framing over `stdio` (Finding 19 & G15):
 * - Enforces hard limits on header bytes (`maxHeaderBytes`) and payload bytes (`maxFrameBytes`).
 * - Supports incremental single-frame extraction (`appendChunk` + `nextEvent`) so backpressured
 *   servers keep excess input in the raw byte buffer without expanding unbounded request queues (G15).
 * - Discards oversized frames in streaming mode without unbounded buffer allocation, recovering
 *   cleanly for subsequent valid messages.
 */
export class StdioRpcFrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private pendingChunks = new FifoQueue<Buffer>();
  private pendingChunkBytes = 0;
  private readonly maxHeaderBytes: number;
  private readonly maxFrameBytes: number;
  private discardRemainingBytes = 0;
  private discardUntilNewline = false;

  constructor(options?: StdioFrameParserOptions) {
    this.maxHeaderBytes = Math.max(64, options?.maxHeaderBytes ?? 8 * 1024);
    this.maxFrameBytes = Math.max(256, options?.maxFrameBytes ?? 4 * 1024 * 1024);
  }

  get bufferedBytes(): number {
    return this.buffer.byteLength + this.pendingChunkBytes;
  }

  clear(): void {
    this.buffer = Buffer.alloc(0);
    this.pendingChunks.clear();
    this.pendingChunkBytes = 0;
    this.discardRemainingBytes = 0;
    this.discardUntilNewline = false;
  }

  appendChunk(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buf.byteLength === 0) return;
    this.pendingChunks.push(buf);
    this.pendingChunkBytes += buf.byteLength;
  }

  private pullIncomingBytes(maxBytes: number): Buffer | null {
    if (maxBytes <= 0 || this.pendingChunks.length === 0) return null;
    const front = this.pendingChunks.shift()!;
    if (front.byteLength <= maxBytes) {
      this.pendingChunkBytes -= front.byteLength;
      return front;
    }
    const take = front.subarray(0, maxBytes);
    const rest = front.subarray(maxBytes);
    // Re-insert remainder at front by rebuilding small slice queue in order
    const rebuilt = new FifoQueue<Buffer>();
    rebuilt.push(rest);
    this.pendingChunks.forEach((c) => rebuilt.push(c));
    this.pendingChunks = rebuilt;
    this.pendingChunkBytes -= take.byteLength;
    return take;
  }

  private discardIncomingStreamBytes(maxDrop: number): number {
    let dropped = 0;
    while (dropped < maxDrop && this.pendingChunks.length > 0) {
      const piece = this.pullIncomingBytes(maxDrop - dropped);
      if (!piece) break;
      dropped += piece.byteLength;
    }
    return dropped;
  }

  private discardIncomingUntilNewline(): boolean {
    while (this.pendingChunks.length > 0) {
      const front = this.pendingChunks.shift()!;
      const nl = front.indexOf(0x0a);
      if (nl === -1) {
        this.pendingChunkBytes -= front.byteLength;
        continue;
      }
      const consumed = nl + 1;
      this.pendingChunkBytes -= consumed;
      if (consumed < front.byteLength) {
        const rest = front.subarray(consumed);
        const rebuilt = new FifoQueue<Buffer>();
        rebuilt.push(rest);
        this.pendingChunks.forEach((c) => rebuilt.push(c));
        this.pendingChunks = rebuilt;
      }
      return true;
    }
    return false;
  }

  nextEvent(): ParsedFrameEvent | null {
    while (this.pendingChunkBytes > 0 || this.buffer.length > 0) {
      // 1. Streaming byte discard for oversized Content-Length bodies
      if (this.discardRemainingBytes > 0) {
        if (this.pendingChunkBytes === 0) break;
        const dropped = this.discardIncomingStreamBytes(this.discardRemainingBytes);
        this.discardRemainingBytes -= dropped;
        if (this.discardRemainingBytes > 0) break;
        continue;
      }

      // 2. Streaming line discard for oversized JSONL lines
      if (this.discardUntilNewline) {
        if (this.pendingChunkBytes === 0) break;
        const foundNl = this.discardIncomingUntilNewline();
        if (!foundNl) break;
        this.discardUntilNewline = false;
        continue;
      }

      if (this.pendingChunkBytes > 0) {
        const capacity = Math.max(
          1,
          this.maxFrameBytes + this.maxHeaderBytes + 16 - this.buffer.length
        );
        const take = this.pullIncomingBytes(capacity);
        if (take) {
          this.buffer = this.buffer.length === 0 ? take : Buffer.concat([this.buffer, take]);
        }
      }

      // Trim leading ASCII whitespace
      let lead = 0;
      while (
        lead < this.buffer.length &&
        (this.buffer[lead] === 0x20 ||
          this.buffer[lead] === 0x09 ||
          this.buffer[lead] === 0x0d ||
          this.buffer[lead] === 0x0a)
      ) {
        lead += 1;
      }
      if (lead > 0) {
        this.buffer = this.buffer.subarray(lead);
      }
      if (this.buffer.length === 0) {
        if (this.pendingChunkBytes > 0) continue;
        break;
      }

      const preview = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii");
      const looksLikeContentLengthPrefix =
        /^content-length\s*:/i.test(preview) ||
        (this.buffer.length < 15 && "content-length:".startsWith(preview.toLowerCase()));

      if (looksLikeContentLengthPrefix && !preview.startsWith("{") && !preview.startsWith("[")) {
        if (
          !/^content-length\s*:/i.test(preview) &&
          this.buffer.length < 16 &&
          this.pendingChunkBytes === 0
        ) {
          break; // Wait for rest of "Content-Length:" keyword
        }
        if (/^content-length\s*:/i.test(preview)) {
          const crlfSep = this.buffer.indexOf("\r\n\r\n");
          const lfSep = this.buffer.indexOf("\n\n");
          let headerEnd = -1;
          let sepLen = 0;
          if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
            headerEnd = crlfSep;
            sepLen = 4;
          } else if (lfSep !== -1) {
            headerEnd = lfSep;
            sepLen = 2;
          }

          if (headerEnd === -1) {
            if (this.buffer.length > this.maxHeaderBytes) {
              this.buffer = Buffer.alloc(0);
              this.discardUntilNewline = true;
              return {
                kind: "error",
                code: -32600,
                message: `Frame error: header exceeded maxHeaderBytes (${this.maxHeaderBytes}).`,
                framing: "content-length",
              };
            }
            if (this.pendingChunkBytes > 0) continue;
            break;
          }

          if (headerEnd > this.maxHeaderBytes) {
            this.buffer = this.buffer.subarray(headerEnd + sepLen);
            return {
              kind: "error",
              code: -32600,
              message: `Frame error: header exceeded maxHeaderBytes (${this.maxHeaderBytes}).`,
              framing: "content-length",
            };
          }

          const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
          const match = headerText.match(/content-length\s*:\s*(\d+)/i);
          if (!match) {
            this.buffer = this.buffer.subarray(headerEnd + sepLen);
            return {
              kind: "error",
              code: -32600,
              message: "Frame error: invalid Content-Length header.",
              framing: "content-length",
            };
          }

          const byteLen = Number.parseInt(match[1], 10);
          const bodyStart = headerEnd + sepLen;
          if (!Number.isSafeInteger(byteLen) || byteLen < 0 || byteLen > this.maxFrameBytes) {
            const alreadyBufferedBody = this.buffer.length - bodyStart;
            if (alreadyBufferedBody >= byteLen && byteLen >= 0) {
              this.buffer = this.buffer.subarray(bodyStart + byteLen);
            } else {
              this.discardRemainingBytes = Math.max(0, byteLen - alreadyBufferedBody);
              this.buffer = Buffer.alloc(0);
            }
            return {
              kind: "error",
              code: -32600,
              message: `Frame error: Content-Length (${byteLen}) exceeds maxFrameBytes (${this.maxFrameBytes}).`,
              framing: "content-length",
            };
          }

          if (this.buffer.length < bodyStart + byteLen) {
            if (this.pendingChunkBytes > 0) continue;
            break;
          }

          const rawJson = this.buffer.subarray(bodyStart, bodyStart + byteLen).toString("utf8");
          this.buffer = this.buffer.subarray(bodyStart + byteLen);
          return { kind: "frame", rawJson, framing: "content-length" };
        }
      }

      // Newline-delimited JSON-RPC (`jsonl`)
      const newlineIdx = this.buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        if (this.buffer.length > this.maxFrameBytes) {
          this.buffer = Buffer.alloc(0);
          this.discardUntilNewline = true;
          return {
            kind: "error",
            code: -32600,
            message: `Frame error: JSONL frame exceeded maxFrameBytes (${this.maxFrameBytes}).`,
            framing: "jsonl",
          };
        }
        if (this.pendingChunkBytes > 0) continue;
        break;
      }

      if (newlineIdx > this.maxFrameBytes) {
        this.buffer = this.buffer.subarray(newlineIdx + 1);
        return {
          kind: "error",
          code: -32600,
          message: `Frame error: JSONL frame exceeded maxFrameBytes (${this.maxFrameBytes}).`,
          framing: "jsonl",
        };
      }

      const line = this.buffer.subarray(0, newlineIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        return { kind: "frame", rawJson: line, framing: "jsonl" };
      }
    }

    return null;
  }

  /**
   * While output is backpressured, extracts only zero-output cancellation notifications
   * (`notifications/cancelled`, `$/cancelRequest`) from the buffered stream while leaving
   * all non-cancelled request bytes inside `parser` in their exact arrival order (F11 & G15).
   * If a buffered request and its matching cancellation both reside in `parser`, drops both
   * before admission so cancelled work never runs and produces zero response.
   */
  extractImmediateCancellations(): ExtractedImmediateCancel[] {
    if (
      this.discardRemainingBytes > 0 ||
      this.discardUntilNewline ||
      this.bufferedBytes === 0
    ) {
      return [];
    }

    let containsCancelHint = this.buffer.includes("cancel");
    if (!containsCancelHint) {
      this.pendingChunks.forEach((c) => {
        if (!containsCancelHint && c.includes("cancel")) {
          containsCancelHint = true;
        }
      });
    }
    if (!containsCancelHint) {
      return [];
    }

    const parts: Buffer[] = [];
    if (this.buffer.byteLength > 0) parts.push(this.buffer);
    this.pendingChunks.forEach((c) => {
      if (c.byteLength > 0) parts.push(c);
    });
    const combined = parts.length === 1 ? parts[0] : Buffer.concat(parts);

    const scanner = new StdioRpcFrameParser({
      maxHeaderBytes: this.maxHeaderBytes,
      maxFrameBytes: this.maxFrameBytes,
    });
    scanner.appendChunk(combined);

    const survivingPieces: Array<Buffer | null> = [];
    const reqIndexById = new Map<string | number, number>();
    const extracted: ExtractedImmediateCancel[] = [];
    let abortedOnFrameError = false;

    while (true) {
      const ev = scanner.nextEvent();
      if (!ev) break;
      if (ev.kind === "error") {
        // Leave original byte stream untouched so normal frame-error ordering runs on drain
        abortedOnFrameError = true;
        break;
      }

      let parsed: unknown;
      let parsedOk = false;
      try {
        parsed = JSON.parse(ev.rawJson);
        parsedOk = true;
      } catch {
        parsedOk = false;
      }

      if (parsedOk && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const method = typeof rec.method === "string" ? rec.method : "";
        const hasExplicitId =
          Object.prototype.hasOwnProperty.call(rec, "id") && rec.id !== undefined;
        const validStructuredParams =
          rec.params === undefined ||
          (typeof rec.params === "object" && rec.params !== null && !Array.isArray(rec.params));

        if (
          rec.jsonrpc === "2.0" &&
          !hasExplicitId &&
          validStructuredParams &&
          (method === "notifications/cancelled" || method === "$/cancelRequest")
        ) {
          const p = rec.params as Record<string, unknown> | undefined;
          const rawTarget = p?.requestId ?? p?.id;
          const targetId =
            typeof rawTarget === "string" ||
            (typeof rawTarget === "number" && Number.isFinite(rawTarget))
              ? rawTarget
              : undefined;
          let droppedBufferedRequest = false;
          if (targetId !== undefined && reqIndexById.has(targetId)) {
            const idx = reqIndexById.get(targetId)!;
            survivingPieces[idx] = null;
            reqIndexById.delete(targetId);
            droppedBufferedRequest = true;
          }
          extracted.push({
            rawCancelRecord: rec,
            targetId,
            droppedBufferedRequest,
          });
          continue;
        }

        const idKey =
          hasExplicitId &&
          (typeof rec.id === "string" ||
            (typeof rec.id === "number" && Number.isFinite(rec.id)))
            ? rec.id
            : undefined;
        const reencoded =
          ev.framing === "content-length"
            ? Buffer.from(
                `Content-Length: ${Buffer.byteLength(ev.rawJson, "utf8")}\r\n\r\n${ev.rawJson}`,
                "utf8"
              )
            : Buffer.from(`${ev.rawJson}\n`, "utf8");
        const slotIdx = survivingPieces.length;
        survivingPieces.push(reencoded);
        if (idKey !== undefined) {
          reqIndexById.set(idKey, slotIdx);
        }
        continue;
      }

      const reencoded =
        ev.framing === "content-length"
          ? Buffer.from(
              `Content-Length: ${Buffer.byteLength(ev.rawJson, "utf8")}\r\n\r\n${ev.rawJson}`,
              "utf8"
            )
          : Buffer.from(`${ev.rawJson}\n`, "utf8");
      survivingPieces.push(reencoded);
    }

    if (abortedOnFrameError || extracted.length === 0) {
      return [];
    }

    // Preserve any incomplete trailing partial frame still inside `scanner`
    if (scanner.buffer.byteLength > 0) {
      survivingPieces.push(scanner.buffer);
    }
    scanner.pendingChunks.forEach((c) => {
      if (c.byteLength > 0) survivingPieces.push(c);
    });

    this.buffer = Buffer.alloc(0);
    this.pendingChunks.clear();
    this.pendingChunkBytes = 0;
    for (const piece of survivingPieces) {
      if (piece && piece.byteLength > 0) {
        this.appendChunk(piece);
      }
    }
    return extracted;
  }

  pushEvents(chunk: Buffer | string): ParsedFrameEvent[] {
    this.appendChunk(chunk);
    const events: ParsedFrameEvent[] = [];
    let ev: ParsedFrameEvent | null;
    while ((ev = this.nextEvent()) !== null) {
      events.push(ev);
    }
    return events;
  }

  push(chunk: Buffer | string): Array<{ rawJson: string; framing: RpcFramingMode }> {
    return this.pushEvents(chunk)
      .filter((e): e is Extract<ParsedFrameEvent, { kind: "frame" }> => e.kind === "frame")
      .map(({ rawJson, framing }) => ({ rawJson, framing }));
  }
}

export function encodeRpcResponse(res: JsonRpcResponse, framing: RpcFramingMode): string {
  const json = JSON.stringify(res);
  if (framing === "content-length") {
    const byteLen = Buffer.byteLength(json, "utf8");
    return `Content-Length: ${byteLen}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

export interface McpStreamServerOptions extends StdioFrameParserOptions {
  /** Maximum concurrently executing tool/RPC requests (default: 4) */
  maxConcurrentRequests?: number;
  /** Maximum total active + queued requests before declining excess work (default: 32) */
  maxPendingRequests?: number;
}

export interface McpStreamServerHandle {
  readonly closed: Promise<void>;
  close(): Promise<void>;
  getStats(): {
    activeRequests: number;
    queuedRequests: number;
    bufferedInputBytes: number;
  };
}

const SWALLOW_TERMINAL_OUTPUT_ERROR = (): void => {
  // Absorbs deferred stream 'error' events emitted by Node Writable after write-callback failure or shutdown (F04)
};

const SWALLOW_TERMINAL_INPUT_ERROR = (): void => {
  // Absorbs deferred stream 'error' events emitted by Node Readable after input stream destruction or shutdown (G04)
};

/**
 * Attaches a bounded, backpressure-aware, cancellable MCP JSON-RPC 2.0 stream server
 * to any Node `Readable` / `Writable` stream pair (used for `process.stdin`/`process.stdout` and stream tests).
 */
export function attachMcpStreamServer(
  client: FanoutClient,
  input: Readable,
  output: Writable,
  options?: McpStreamServerOptions
): McpStreamServerHandle {
  const maxConcurrent = Math.max(1, options?.maxConcurrentRequests ?? 4);
  const maxPending = Math.max(maxConcurrent, options?.maxPendingRequests ?? 32);
  const dispatch = createMcpRpcDispatcher(client);
  const parser = new StdioRpcFrameParser(options);

  interface ActiveTaskState {
    controller: AbortController;
    cancelled: boolean;
  }

  interface QueuedTask {
    idKey?: string | number;
    parsed: Record<string, unknown>;
    framing: RpcFramingMode;
    state: ActiveTaskState;
  }

  const activeTasks = new Map<string | number, Set<ActiveTaskState>>();
  const workQueue = new FifoQueue<QueuedTask>();
  const outboundQueue = new FifoQueue<string>();

  let activeCount = 0;
  let controlActiveCount = 0;
  let pendingWrites = 0;
  const maxBufferedInputBytesDuringBackpressure = Math.max(
    16 * 1024,
    Math.min(options?.maxFrameBytes ?? 4 * 1024 * 1024, maxPending * 4096)
  );
  let parserMayHaveCompleteFrames = false;
  let inputPausedForFlood = false;
  let pausedForBackpressure = false;
  let inputEnded = false;
  let inputBroken = false;
  let aborted = false;
  let outputBroken = false;
  let keepTerminalOutputErrorAbsorber = false;
  let outputAbsorberAttached = false;
  let keepTerminalInputErrorAbsorber = false;
  let inputAbsorberAttached = false;
  let closedResolved = false;

  let resolveClosed!: () => void;
  const closed = new Promise<void>((res) => {
    resolveClosed = res;
  });

  const ensureTerminalOutputErrorAbsorber = (): void => {
    keepTerminalOutputErrorAbsorber = true;
    if (!outputAbsorberAttached) {
      outputAbsorberAttached = true;
      output.on("error", SWALLOW_TERMINAL_OUTPUT_ERROR);
    }
  };

  const ensureTerminalInputErrorAbsorber = (): void => {
    keepTerminalInputErrorAbsorber = true;
    if (!inputAbsorberAttached) {
      inputAbsorberAttached = true;
      input.on("error", SWALLOW_TERMINAL_INPUT_ERROR);
    }
  };

  const cleanupListeners = (): void => {
    input.off("data", onData);
    input.off("end", onInputEnd);
    input.off("close", onInputClose);
    if (keepTerminalInputErrorAbsorber || inputBroken) {
      ensureTerminalInputErrorAbsorber();
    }
    input.off("error", onInputBroken);

    output.off("drain", onOutputDrain);
    output.off("close", onOutputBroken);
    if (keepTerminalOutputErrorAbsorber || outputBroken || pendingWrites > 0) {
      ensureTerminalOutputErrorAbsorber();
    }
    output.off("error", onOutputBroken);
  };

  const maybeFinishShutdown = (): void => {
    if (closedResolved) return;
    if (aborted) {
      if (activeCount === 0 && controlActiveCount === 0) {
        closedResolved = true;
        cleanupListeners();
        resolveClosed();
      }
      return;
    }
    if (
      inputEnded &&
      activeCount === 0 &&
      controlActiveCount === 0 &&
      workQueue.length === 0 &&
      !parserMayHaveCompleteFrames &&
      outboundQueue.length === 0 &&
      pendingWrites === 0 &&
      !pausedForBackpressure
    ) {
      closedResolved = true;
      cleanupListeners();
      resolveClosed();
    }
  };

  /**
   * Unified idempotent stop routine shared by broken-input errors, broken-output errors,
   * and explicit `close()` (Ponytail Track 1, F04 & G04). Preserves terminal stream error
   * absorbers when streams fail so Node never raises `Unhandled 'error' event`.
   */
  const stopServer = (reason: "input_broken" | "output_broken" | "explicit_close"): void => {
    if (reason === "input_broken") {
      inputBroken = true;
      ensureTerminalInputErrorAbsorber();
    }
    if (reason === "output_broken" || pendingWrites > 0) {
      outputBroken = outputBroken || reason === "output_broken";
      ensureTerminalOutputErrorAbsorber();
    }
    if (aborted) {
      maybeFinishShutdown();
      return;
    }
    aborted = true;
    pausedForBackpressure = false;
    inputPausedForFlood = false;
    parserMayHaveCompleteFrames = false;
    input.off("data", onData);
    parser.clear();
    outboundQueue.clear();

    const abortMsg =
      reason === "input_broken"
        ? "MCP input stream closed"
        : reason === "output_broken"
        ? "MCP output stream closed"
        : "MCP server shutting down";

    workQueue.forEach((queued) => {
      queued.state.cancelled = true;
      queued.state.controller.abort(new Error(abortMsg));
    });
    workQueue.clear();

    for (const set of activeTasks.values()) {
      for (const st of set) {
        st.cancelled = true;
        st.controller.abort(new Error(abortMsg));
      }
    }
    activeTasks.clear();
    maybeFinishShutdown();
  };

  const onInputBroken = (): void => {
    stopServer("input_broken");
  };

  const onOutputBroken = (): void => {
    stopServer("output_broken");
  };

  const isOutputWritable = (): boolean => {
    const outState = output as Writable & {
      writableEnded?: boolean;
      writableDestroyed?: boolean;
      destroyed?: boolean;
    };
    return !(
      aborted ||
      outputBroken ||
      outState.writableEnded ||
      outState.writableDestroyed ||
      outState.destroyed
    );
  };

  const maybePauseInputForBackpressure = (): void => {
    if (
      pausedForBackpressure &&
      parser.bufferedBytes >= maxBufferedInputBytesDuringBackpressure &&
      !inputPausedForFlood &&
      !inputEnded &&
      !aborted
    ) {
      inputPausedForFlood = true;
      input.pause?.();
    }
  };

  const writeEncodedFrame = (encoded: string): boolean => {
    if (!isOutputWritable()) {
      return false;
    }
    pendingWrites += 1;
    let canContinue = true;
    try {
      canContinue = output.write(encoded, (err) => {
        pendingWrites = Math.max(0, pendingWrites - 1);
        if (err) {
          stopServer("output_broken");
          return;
        }
        maybeFinishShutdown();
      });
    } catch {
      pendingWrites = Math.max(0, pendingWrites - 1);
      stopServer("output_broken");
      return false;
    }

    if (!canContinue && !pausedForBackpressure && !outputBroken && !aborted) {
      pausedForBackpressure = true;
      maybePauseInputForBackpressure();
    }
    return !pausedForBackpressure && !outputBroken && !aborted;
  };

  const flushOutboundQueue = (): void => {
    while (
      !aborted &&
      !outputBroken &&
      !pausedForBackpressure &&
      outboundQueue.length > 0
    ) {
      const nextFrame = outboundQueue.shift()!;
      if (!writeEncodedFrame(nextFrame)) {
        break;
      }
    }
  };

  /**
   * Common bounded writer for ALL outbound JSON-RPC messages — normal responses,
   * fast-lane control replies (`ping`/`initialize`), protocol/parse errors, and `-32000` busy errors (F11).
   */
  const writeResponse = (res: JsonRpcResponse, framing: RpcFramingMode): void => {
    if (!isOutputWritable()) {
      return;
    }
    const encoded = encodeRpcResponse(res, framing);
    if (pausedForBackpressure || outboundQueue.length > 0) {
      outboundQueue.push(encoded);
      return;
    }
    writeEncodedFrame(encoded);
  };

  const cancelRequestById = (requestId: string | number, reason?: string): void => {
    const errReason = new Error(reason ? `Cancelled: ${reason}` : "Request cancelled by client");

    // Cancel and remove any matching pending task(s) still in workQueue without retaining an ID marker (R09)
    workQueue.removeMatching(
      (task) => task.idKey === requestId,
      (task) => {
        task.state.cancelled = true;
        task.state.controller.abort(errReason);
      }
    );

    // Cancel any matching currently executing task(s); unknown or already-completed IDs are ignored per MCP spec (R09)
    const activeSet = activeTasks.get(requestId);
    if (activeSet) {
      for (const st of activeSet) {
        st.cancelled = true;
        st.controller.abort(errReason);
      }
      activeTasks.delete(requestId);
    }
    maybeFinishShutdown();
  };

  /**
   * Shared control-lane completion handler (Ponytail #1 & G03):
   * decrements `controlActiveCount` and ALWAYS runs `drainAll()` so subsequent requests
   * arriving in the same input chunk after a cancellation notification never stall.
   */
  const runControlDispatch = (payload: unknown, framing?: RpcFramingMode): void => {
    controlActiveCount += 1;
    void dispatch(payload, { onCancelRequest: cancelRequestById })
      .then((res) => {
        if (res && framing && !aborted && !outputBroken) {
          writeResponse(res, framing);
        }
      })
      .finally(() => {
        controlActiveCount -= 1;
        drainAll();
      });
  };

  const processImmediateCancellationsInParser = (): void => {
    if (aborted || outputBroken || parser.bufferedBytes === 0) return;
    const extracted = parser.extractImmediateCancellations();
    for (const item of extracted) {
      if (!item.droppedBufferedRequest) {
        runControlDispatch(item.rawCancelRecord);
      }
    }
  };

  const pumpQueue = (): void => {
    while (
      !aborted &&
      !outputBroken &&
      !pausedForBackpressure &&
      outboundQueue.length === 0 &&
      activeCount < maxConcurrent &&
      workQueue.length > 0
    ) {
      const task = workQueue.shift()!;
      if (task.state.cancelled) {
        continue;
      }

      activeCount += 1;
      if (task.idKey !== undefined) {
        let bucket = activeTasks.get(task.idKey);
        if (!bucket) {
          bucket = new Set();
          activeTasks.set(task.idKey, bucket);
        }
        bucket.add(task.state);
      }

      void dispatch(task.parsed, {
        signal: task.state.controller.signal,
        onCancelRequest: cancelRequestById,
      })
        .then((response) => {
          if (task.state.cancelled || aborted || outputBroken) {
            return;
          }
          if (response) {
            writeResponse(response, task.framing);
          }
        })
        .finally(() => {
          if (task.idKey !== undefined) {
            const bucket = activeTasks.get(task.idKey);
            if (bucket) {
              bucket.delete(task.state);
              if (bucket.size === 0) {
                activeTasks.delete(task.idKey);
              }
            }
          }
          activeCount -= 1;
          drainAll();
        });
    }
  };

  const handleParsedEvent = (ev: ParsedFrameEvent): void => {
    if (aborted || outputBroken) return;

    if (ev.kind === "error") {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: ev.code, message: ev.message },
        },
        ev.framing
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(ev.rawJson);
    } catch {
      writeResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON payload." },
        },
        ev.framing
      );
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      runControlDispatch(parsed, ev.framing);
      return;
    }

    const rec = parsed as Record<string, unknown>;
    const method = typeof rec.method === "string" ? rec.method : "";
    const hasExplicitId = Object.prototype.hasOwnProperty.call(rec, "id") && rec.id !== undefined;
    const idKey =
      hasExplicitId &&
      (typeof rec.id === "string" || (typeof rec.id === "number" && Number.isFinite(rec.id)))
        ? rec.id
        : undefined;

    // Fast control lane: cancellations, notifications, pings, and initialize bypass slow queued crawls
    // while serialized (`controlActiveCount === 0`) so backpressure halts further control replies immediately (F11 & G03).
    if (
      method === "notifications/cancelled" ||
      method === "$/cancelRequest" ||
      method.startsWith("notifications/") ||
      method === "ping" ||
      method === "initialize" ||
      !hasExplicitId
    ) {
      runControlDispatch(rec, ev.framing);
      return;
    }

    // Enforce hard queue saturation limit predictably via the shared bounded writer (F11 & G15)
    if (activeCount + workQueue.length >= maxPending) {
      if (hasExplicitId && isValidJsonRpcId(rec.id)) {
        writeResponse(
          {
            jsonrpc: "2.0",
            id: rec.id,
            error: {
              code: -32000,
              message: `Server busy: pending request limit (${maxPending}) exceeded.`,
            },
          },
          ev.framing
        );
      }
      return;
    }

    workQueue.push({
      idKey,
      parsed: rec,
      framing: ev.framing,
      state: {
        controller: new AbortController(),
        cancelled: false,
      },
    });
    pumpQueue();
  };

  const processParserFrames = (): void => {
    while (
      !aborted &&
      !outputBroken &&
      !pausedForBackpressure &&
      outboundQueue.length === 0 &&
      controlActiveCount === 0
    ) {
      const next = parser.nextEvent();
      if (next === null) {
        parserMayHaveCompleteFrames = false;
        break;
      }
      handleParsedEvent(next);
    }

    if (pausedForBackpressure || controlActiveCount > 0) {
      processImmediateCancellationsInParser();
      maybePauseInputForBackpressure();
    } else if (
      inputPausedForFlood &&
      parser.bufferedBytes < maxBufferedInputBytesDuringBackpressure &&
      !inputEnded &&
      !aborted &&
      !outputBroken
    ) {
      inputPausedForFlood = false;
      input.resume?.();
    }
  };

  const drainAll = (): void => {
    flushOutboundQueue();
    if (!pausedForBackpressure && outboundQueue.length === 0 && !aborted && !outputBroken) {
      pumpQueue();
      processParserFrames();
      pumpQueue();
    } else if (!aborted && !outputBroken) {
      processImmediateCancellationsInParser();
      maybePauseInputForBackpressure();
    }
    maybeFinishShutdown();
  };

  const onOutputDrain = (): void => {
    if (!pausedForBackpressure) return;
    pausedForBackpressure = false;
    flushOutboundQueue();
    drainAll();
  };

  const onData = (chunk: Buffer | string): void => {
    if (inputEnded || aborted || outputBroken) return;
    parser.appendChunk(chunk);
    if (parser.bufferedBytes > 0) {
      parserMayHaveCompleteFrames = true;
    }
    drainAll();
  };

  const onInputEnd = (): void => {
    if (inputEnded || aborted) return;
    // End of input stops accepting new chunks while draining all already-received frames & accepted work (R05 & F11)
    inputEnded = true;
    input.off("data", onData);
    drainAll();
  };

  const onInputClose = (): void => {
    if (aborted || inputEnded) return;
    const inState = input as Readable & {
      readableEnded?: boolean;
      destroyed?: boolean;
    };
    if (inState.destroyed && !inState.readableEnded) {
      stopServer("input_broken");
      return;
    }
    onInputEnd();
  };

  output.on("drain", onOutputDrain);
  output.on("error", onOutputBroken);
  output.once("close", onOutputBroken);
  input.on("data", onData);
  input.on("error", onInputBroken);
  input.once("end", onInputEnd);
  input.once("close", onInputClose);
  input.resume?.();

  return {
    closed,
    async close(): Promise<void> {
      stopServer("explicit_close");
      await closed;
    },
    getStats() {
      return {
        activeRequests: activeCount,
        queuedRequests: workQueue.length,
        bufferedInputBytes: parser.bufferedBytes,
      };
    },
  };
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const HELP_TEXT = `fanout-mcp (@argon/fanout-js v${FANOUT_VERSION}) — Zero-Key Metasearch, Crawler, Local BM25 & MCP Server

Usage:
  fanout-mcp [--config <settings.yml>]              Start stdio Model Context Protocol (MCP) server
  fanout-mcp --check-config [settings.yml]          Validate settings.yml strictly and print summary
  fanout-mcp --check-engines [options]              Probe zero-key search providers and print readiness table

Options for --check-engines:
  --preset <name>       Engine preset (agent, open_apis, general, dev, science, packages, news, images, media, all)
  --engines <csv>       Comma-separated engine IDs (e.g. wikipedia,marginalia,github)
  --query <text>        Canary search query (default: "typescript")
  --timeout <ms>        Per-engine timeout in ms (default: 6000)
  --json                Output structured JSON report instead of table
`;

function loadOptionalYaml(explicitPath?: string): { yaml?: string; resolvedPath?: string } {
  if (explicitPath) {
    const abs = resolve(explicitPath);
    return { yaml: readFileSync(abs, "utf8"), resolvedPath: abs };
  }
  const defaultLocal = resolve(process.cwd(), "settings.yml");
  if (existsSync(defaultLocal)) {
    return { yaml: readFileSync(defaultLocal, "utf8"), resolvedPath: defaultLocal };
  }
  return {};
}

/**
 * Executes CLI diagnostic flags (`--help`, `--check-config`, `--check-engines`), returning an
 * exit code (`0` or `1`), or returns `"mcp"` when the process should enter `stdio` MCP server mode.
 * Validates all flags, required operands, conflicting modes, and integer timeout bounds strictly
 * BEFORE opening configuration files or creating a `FanoutClient` (G16).
 */
export async function runCliCommand(
  argv: string[],
  io: CliIo = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  },
  customClient?: FanoutClient
): Promise<number | "mcp"> {
  let helpRequested = false;
  let explicitConfigPath: string | undefined;
  let positionalConfigPath: string | undefined;
  let checkConfigMode = false;
  let checkEnginesMode = false;
  let preset: EnginePreset | undefined;
  let engines: string | undefined;
  let canaryQuery: string | undefined;
  let timeoutMs: number | undefined;
  let jsonOutput = false;
  const engineOnlyFlagsUsed: string[] = [];

  const failCli = (message: string): 1 => {
    io.stderr(`CLI Error: ${message}\n`);
    return 1;
  };

  const readRequiredValue = (flag: string, idx: number): { value?: string; error?: string } => {
    if (idx + 1 >= argv.length) {
      return { error: `Missing value for ${flag}.` };
    }
    const val = argv[idx + 1];
    if (!val || !val.trim() || val.startsWith("-")) {
      return { error: `Missing or invalid value for ${flag}: "${val ?? ""}".` };
    }
    return { value: val };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      helpRequested = true;
      continue;
    }
    if (arg === "--config") {
      const res = readRequiredValue("--config", i);
      if (res.error) return failCli(res.error);
      if (explicitConfigPath !== undefined) {
        return failCli("Duplicate --config argument.");
      }
      explicitConfigPath = res.value;
      i += 1;
      continue;
    }
    if (arg === "--check-config") {
      if (checkConfigMode) {
        return failCli("Duplicate --check-config argument.");
      }
      checkConfigMode = true;
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        positionalConfigPath = argv[++i];
      }
      continue;
    }
    if (arg === "--check-engines") {
      if (checkEnginesMode) {
        return failCli("Duplicate --check-engines argument.");
      }
      checkEnginesMode = true;
      continue;
    }
    if (arg === "--preset") {
      const res = readRequiredValue("--preset", i);
      if (res.error) return failCli(res.error);
      if (!Object.prototype.hasOwnProperty.call(ENGINE_PRESETS, res.value!)) {
        return failCli(
          `Unknown preset "${res.value}". Valid presets: ${Object.keys(ENGINE_PRESETS).join(", ")}.`
        );
      }
      preset = res.value as EnginePreset;
      engineOnlyFlagsUsed.push("--preset");
      i += 1;
      continue;
    }
    if (arg === "--engines") {
      const res = readRequiredValue("--engines", i);
      if (res.error) return failCli(res.error);
      engines = res.value;
      engineOnlyFlagsUsed.push("--engines");
      i += 1;
      continue;
    }
    if (arg === "--query") {
      if (i + 1 >= argv.length) {
        return failCli("Missing value for --query.");
      }
      const val = argv[i + 1];
      if (!val || !val.trim() || val === "--check-config" || val === "--check-engines") {
        return failCli(`Missing or invalid value for --query: "${val ?? ""}".`);
      }
      canaryQuery = val;
      engineOnlyFlagsUsed.push("--query");
      i += 1;
      continue;
    }
    if (arg === "--timeout") {
      if (i + 1 >= argv.length) {
        return failCli("Missing value for --timeout.");
      }
      const rawTimeout = argv[++i];
      if (!/^\d+$/.test(rawTimeout)) {
        return failCli(
          `Invalid --timeout "${rawTimeout}": expected an integer in [1, ${MAX_TIMEOUT_MS}].`
        );
      }
      const parsedTimeout = Number(rawTimeout);
      if (
        !Number.isSafeInteger(parsedTimeout) ||
        parsedTimeout < 1 ||
        parsedTimeout > MAX_TIMEOUT_MS
      ) {
        return failCli(
          `Invalid --timeout "${rawTimeout}": expected an integer in [1, ${MAX_TIMEOUT_MS}].`
        );
      }
      timeoutMs = parsedTimeout;
      engineOnlyFlagsUsed.push("--timeout");
      continue;
    }
    if (arg === "--json") {
      jsonOutput = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return failCli(`Unknown option "${arg}". Run with --help for usage.`);
    }
    return failCli(`Unexpected positional argument "${arg}". Run with --help for usage.`);
  }

  if (helpRequested) {
    io.stdout(`${HELP_TEXT}\n`);
    return 0;
  }

  if (checkConfigMode && checkEnginesMode) {
    return failCli("Conflicting modes: cannot combine --check-config and --check-engines.");
  }

  if (explicitConfigPath !== undefined && positionalConfigPath !== undefined) {
    return failCli(
      "Conflicting configuration paths: pass either --check-config <path> or --config <path>, not both."
    );
  }

  if (!checkEnginesMode && engineOnlyFlagsUsed.length > 0) {
    return failCli(
      `Option(s) ${Array.from(new Set(engineOnlyFlagsUsed)).join(", ")} require --check-engines.`
    );
  }

  if (jsonOutput && !checkConfigMode && !checkEnginesMode) {
    return failCli("--json requires --check-config or --check-engines.");
  }

  if (engines !== undefined && !customClient) {
    try {
      parseEnginesParam(engines, {
        strict: true,
        allowedIds: new Set<string>([...ALL_ENGINE_IDS, ...providerSettings().ids]),
      });
    } catch (err) {
      return failCli(err instanceof Error ? err.message : String(err));
    }
  }

  const configPath = explicitConfigPath ?? positionalConfigPath;

  if (checkConfigMode) {
    try {
      const target = configPath ?? "settings.yml";
      const abs = resolve(target);
      const rawYaml = readFileSync(abs, "utf8");
      const parsed = parseSettingsYaml(rawYaml, {
        allowedEngineIds: new Set<string>([...ALL_ENGINE_IDS, ...providerSettings().ids]),
      });
      const summary = {
        ok: true,
        configPath: abs,
        defaultPreset: parsed.defaultPreset,
        enginesCount: parsed.engines.length,
        engines: parsed.engines,
        formats: parsed.formats,
        blockPrivateNetworks: parsed.reader.blockPrivateNetworks !== false,
        respectRobotsTxt: Boolean(parsed.reader.respectRobotsTxt),
      };
      io.stdout(
        jsonOutput
          ? `${JSON.stringify(summary, null, 2)}\n`
          : `Configuration OK (${abs})\nPreset: ${summary.defaultPreset} · Engines (${summary.enginesCount}): ${summary.engines.join(", ")}\nSSRF blockPrivateNetworks: ${summary.blockPrivateNetworks} · respectRobotsTxt: ${summary.respectRobotsTxt}\n`
      );
      return 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`Configuration Error: ${msg}\n`);
      return 1;
    }
  }

  if (checkEnginesMode) {
    try {
      const { yaml } = loadOptionalYaml(configPath);
      const client = customClient ?? (await createCliClient(yaml));
      const report = await client.checkEngines({
        preset,
        engines,
        canaryQuery,
        timeoutMs,
      });
      io.stdout(
        jsonOutput ? `${JSON.stringify(report, null, 2)}\n` : `${report.formattedTable}\n`
      );
      return 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      io.stderr(`Engine Check Error: ${msg}\n`);
      return 1;
    }
  }

  return "mcp";
}

export async function startStdioMcpServer(
  configPath?: string,
  options?: McpStreamServerOptions
): Promise<McpStreamServerHandle> {
  const { yaml } = loadOptionalYaml(configPath);
  const client = await createCliClient(yaml);
  return attachMcpStreamServer(client, process.stdin, process.stdout, options);
}

function extractConfigArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

function resolveCanonicalCliPath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Symlink-aware direct-execution detector so Unix/macOS/Windows `npm` `.bin/fanout-mcp` symlinks
 * launch the CLI server reliably while `import("@argon/fanout-js/mcp")` stays side-effect free (R15).
 */
export function isCliEntrypoint(metaUrl: string, argv1?: string): boolean {
  try {
    if (!argv1) return false;
    return resolveCanonicalCliPath(fileURLToPath(metaUrl)) === resolveCanonicalCliPath(argv1);
  } catch {
    return false;
  }
}

const isDirectExecution = isCliEntrypoint(import.meta.url, process.argv[1]);

if (isDirectExecution) {
  const args = process.argv.slice(2);
  runCliCommand(args)
    .then((outcome) => {
      if (outcome === "mcp") {
        return startStdioMcpServer(extractConfigArg(args));
      }
      process.exitCode = outcome;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal fanout-mcp error: ${msg}\n`);
      process.exitCode = 1;
    });
}
