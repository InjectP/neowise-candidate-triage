import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify as defaultClassify } from "./mock-ai.mjs";

export const TOPICS = new Set(["delivery", "pricing", "other"]);
export const MODEL_TIMEOUT_MS = 300;
export const MAX_TEXT_LENGTH = 10_000;
export const MAX_DRAFT_LENGTH = 5_000;
export const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_DRAIN_BYTES = 16 * 1024 * 1024;
const INVISIBLE = /[\s\u200b-\u200d\u2060\ufeff]/g;

const html = await readFile(new URL("./index.html", import.meta.url));

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };

class InvalidInput extends Error {}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_DRAIN_BYTES) {
      request.destroy();
      throw new InvalidInput("body too large");
    }
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw new InvalidInput("body too large");
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInput("malformed JSON");
  }
  const text = body && typeof body === "object" && !Array.isArray(body) ? body.text : undefined;
  if (typeof text !== "string" || text.replace(INVISIBLE, "") === "") throw new InvalidInput("text is required");
  if (text.length > MAX_TEXT_LENGTH) throw new InvalidInput("text is too long");
  return text;
}

export function parseModelOutput(raw) {
  if (typeof raw !== "string") return null;
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const { topic, draft } = result;
  if (typeof topic !== "string" || !TOPICS.has(topic)) return null;
  if (typeof draft !== "string") return null;
  const trimmed = draft.trim();
  if (trimmed === "" || trimmed.length > MAX_DRAFT_LENGTH) return null;
  return { topic, draft: trimmed };
}

async function classifyWithTimeout(classify, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("model timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createApp({
  classify = defaultClassify,
  timeoutMs = MODEL_TIMEOUT_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  async function handleTriage(request, response) {
    let text;
    try {
      text = await readText(request);
    } catch (error) {
      if (error instanceof InvalidInput) return json(response, 400, INVALID_INPUT);
      throw error;
    }
    let raw;
    try {
      raw = await classifyWithTimeout(classify, text, timeoutMs);
    } catch {
      return json(response, 200, MANUAL_REVIEW);
    }
    const result = parseModelOutput(raw);
    if (!result) return json(response, 200, MANUAL_REVIEW);
    return json(response, 200, { status: "ready", ...result });
  }

  const serverOptions = {
    requestTimeout: requestTimeoutMs,
    headersTimeout: requestTimeoutMs,
    connectionsCheckingInterval: Math.min(1_000, requestTimeoutMs),
  };
  return createServer(serverOptions, async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch {
      if (!response.headersSent) json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const server = createApp();
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(`Порт ${port} занят. Остановите другой процесс или задайте другой порт: PORT=3001 node server.mjs`);
    } else {
      console.error(`Не удалось запустить сервер: ${error.message}`);
    }
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Listening on http://127.0.0.1:${port}`);
  });
}
