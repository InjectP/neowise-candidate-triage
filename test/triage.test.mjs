import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createApp } from "../server.mjs";

let server;
let baseUrl;

before(async () => {
  server = createApp();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function post(body, raw = false) {
  return fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw ? body : JSON.stringify(body),
  });
}

async function triage(text) {
  const response = await post({ text });
  return { status: response.status, body: await response.json() };
}

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

test("ready: delivery request", async () => {
  const { status, body } = await triage("Когда будет доставка заказа?");
  assert.equal(status, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "delivery");
  assert.ok(body.draft.trim().length > 0);
});

test("ready: pricing and other topics", async () => {
  assert.equal((await triage("Какая цена?")).body.topic, "pricing");
  assert.equal((await triage("Здравствуйте")).body.topic, "other");
});

for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`manual_review on ${marker}`, async () => {
    const started = Date.now();
    const { status, body } = await triage(`Доставка ${marker}`);
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
    assert.ok(Date.now() - started < 1_000, "must not wait for the slow model");
  });
}

test("manual_review when the model ignores the abort signal", async () => {
  const slow = createApp({ classify: () => new Promise(() => {}), timeoutMs: 50 });
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${slow.address().port}/api/triage`, {
      method: "POST",
      body: JSON.stringify({ text: "hi" }),
    });
    assert.deepEqual(await response.json(), MANUAL_REVIEW);
  } finally {
    await new Promise((resolve) => slow.close(resolve));
  }
});

test("manual_review when the model returns a non-object or wrong types", async () => {
  for (const output of ["null", "[]", '"text"', '{"topic":"other","draft":5}', '{"topic":1,"draft":"x"}']) {
    const app = createApp({ classify: async () => output });
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${app.address().port}/api/triage`, {
        method: "POST",
        body: JSON.stringify({ text: "hi" }),
      });
      assert.deepEqual(await response.json(), MANUAL_REVIEW, output);
    } finally {
      await new Promise((resolve) => app.close(resolve));
    }
  }
});

const invalidBodies = [
  ["malformed JSON", "{not json", true],
  ["empty body", "", true],
  ["missing text", {}],
  ["empty text", { text: "" }],
  ["whitespace text", { text: "   \n\t" }],
  ["number text", { text: 42 }],
  ["null text", { text: null }],
  ["array body", [1, 2]],
  ["null body", null],
];

for (const [name, body, raw] of invalidBodies) {
  test(`400 invalid_input: ${name}`, async () => {
    const response = await post(body, raw);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  });
}

test("400 invalid_input: zero-width characters only", async () => {
  const response = await post({ text: "\u200b\u200c\ufeff " });
  assert.equal(response.status, 400);
});

test("text length limit", async () => {
  assert.equal((await triage("а".repeat(10_000))).body.status, "ready");
  const tooLong = await triage("а".repeat(10_001));
  assert.equal(tooLong.status, 400);
  assert.deepEqual(tooLong.body, { status: "invalid_input" });
});

test("1M characters is rejected and the server keeps serving", async () => {
  const huge = await triage("а".repeat(1_000_000));
  assert.equal(huge.status, 400);
  assert.deepEqual(huge.body, { status: "invalid_input" });
  const next = await triage("🚚 доставка?");
  assert.equal(next.status, 200);
  assert.equal(next.body.topic, "delivery");
});

async function withApp(options, run) {
  const app = createApp(options);
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${app.address().port}`, app.address().port);
  } finally {
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  }
}

test("draft length limit", async () => {
  for (const [length, expected] of [[5_000, "ready"], [5_001, "manual_review"]]) {
    const output = JSON.stringify({ topic: "other", draft: "д".repeat(length) });
    await withApp({ classify: async () => output }, async (url) => {
      const response = await fetch(`${url}/api/triage`, { method: "POST", body: JSON.stringify({ text: "hi" }) });
      assert.equal((await response.json()).status, expected, `draft of ${length}`);
    });
  }
});

test("slow client is disconnected after the request timeout", async () => {
  await withApp({ requestTimeoutMs: 300 }, async (_url, port) => {
    const started = Date.now();
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write("POST /api/triage HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"te");
      });
      let data = "";
      socket.on("data", (chunk) => { data += chunk; });
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
      setTimeout(() => reject(new Error("socket was not closed")), 5_000);
    });
    assert.match(reply, /^HTTP\/1\.1 408/);
    assert.ok(Date.now() - started < 3_000);
  });
});

test("busy port gives a clear message instead of a stack trace", async () => {
  await withApp({}, async (_url, port) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../server.mjs", import.meta.url))], {
      env: { ...process.env, PORT: String(port) },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`Порт ${port} занят`));
    assert.doesNotMatch(stderr, /at .*\.mjs/);
  });
});

test("404 for unknown routes", async () => {
  const response = await fetch(`${baseUrl}/api/unknown`);
  assert.equal(response.status, 404);
});
