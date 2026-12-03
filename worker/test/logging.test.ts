import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorSite } from "../src/diagnostics";
import worker from "../src/index";
import { assertionHeaders, makeRoot, type TestRoot } from "./appattest";
import { jsonRequest, openSession } from "./request";
import {
  compactBody,
  decideBody,
  haikuReply,
  jevReply,
  phraseBody,
  shortSentence,
  sonnetStream,
  speakBody,
  stubUpstream,
} from "./upstream";
import { attestEnv, seedDevice, wipeStorage } from "./workers";

const marker = "MARKER-7f3a-private-words";
let output: string;

beforeEach(async () => {
  await wipeStorage();
  output = "";
  const keep = (...args: unknown[]) => void (output += args.map(String).join(" ") + "\n");
  for (const level of ["log", "error", "warn", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(keep);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const call = async (
  path: string,
  body: unknown,
  testEnv: Env = env,
  headers: Record<string, string> = {},
) => {
  const ctx = createExecutionContext();
  const device = { "x-device": "logging", ...headers };
  await worker.fetch(jsonRequest("/v1/session/start", {}, device), testEnv, ctx);
  const res = await worker.fetch(jsonRequest(path, body, device), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

describe("what the log keeps of a failure", () => {
  it("logs a Jev failure's status, size, and code and none of its text", async () => {
    const reply = { code: "model_crashed", message: marker };
    stubUpstream({ status: 500, body: reply });
    const res = await call("/v1/decide", decideBody);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "jev", status: 500, detail: "upstream error" });
    expect(output).not.toContain(marker);
    expect(output).toContain(
      `jev 500 {"length":${JSON.stringify(reply).length},"code":"model_crashed"}`,
    );
  });

  it("drops a code that is not a plain code", async () => {
    stubUpstream({ status: 500, body: { code: `Bad ${marker}` } });
    await call("/v1/decide", decideBody);
    expect(output).not.toContain(marker);
    expect(output).toMatch(/jev 500 \{"length":\d+\}/);
  });

  it("logs an ElevenLabs failure's status and size and none of its text", async () => {
    stubUpstream({ status: 500, body: `not json ${marker}` });
    const res = await call("/v1/speak", speakBody);
    expect(res.status).toBe(502);
    expect(output).not.toContain(marker);
    expect(output).toContain(`elevenlabs 500 {"length":${`not json ${marker}`.length}}`);
  });

  it("logs an Anthropic failure's type and request id and none of its message", async () => {
    stubUpstream({
      status: 400,
      body: { type: "error", error: { type: "invalid_request_error", message: marker } },
      headers: { "request-id": "req_011CSHoEeqs5C35K2UUqR7Fy" },
    });
    const res = await call("/v1/compact", compactBody);
    expect(res.status).toBe(502);
    expect(output).not.toContain(marker);
    expect(output).toContain('anthropic 400 {"length":');
    expect(output).toContain(
      '"code":"invalid_request_error","requestId":"req_011CSHoEeqs5C35K2UUqR7Fy"',
    );
  });

  it("logs a connection error with no status and none of its message", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError(`connect failed ${marker}`)));
    const res = await call("/v1/compact", compactBody);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "anthropic", detail: "upstream error" });
    expect(output).not.toContain(marker);
    expect(output).toMatch(/anthropic undefined \{"length":\d+\}/);
  }, 15_000);

  it("logs a refusal's category and not its explanation", async () => {
    stubUpstream({
      body: {
        ...haikuReply,
        stop_reason: "refusal",
        stop_details: { type: "refusal", category: "cyber", explanation: marker },
      },
    });
    const res = await call("/v1/compact", compactBody);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "anthropic refused" });
    expect(output).not.toContain(marker);
    expect(output).toContain("anthropic refused cyber");
  });

  it("logs an uncaught error's name and frames and not its message", async () => {
    const broken = {
      ...env,
      PROVIDER_BUDGET: {
        getByName: () => {
          throw new TypeError(`Unexpected token ${marker}`);
        },
      },
    } as unknown as Env;
    stubUpstream({ body: jevReply });
    const res = await call("/v1/decide", decideBody, broken);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect(output).not.toContain(marker);
    expect(output).toMatch(/uncaught TypeError < /);
    expect(output).toContain('"status":500');
    expect(output).toContain('"outcome":"internal"');
  });

  it("logs a refused deferred charge's name and not its message", async () => {
    const budgets = {
      getByName: () => ({
        spent: () => Promise.resolve(0),
        add: () => Promise.reject(new Error(marker)),
      }),
    } as unknown as Env["PROVIDER_BUDGET"];
    stubUpstream({ body: jevReply });
    const res = await call("/v1/decide", decideBody, { ...env, PROVIDER_BUDGET: budgets });
    expect(res.status).toBe(200);
    expect(output).not.toContain(marker);
    expect(output).toMatch(/charge jev \d{4}-\d\d-\d\d Error < /);
  });
});

const failingPut = {
  get: (key: string, type: "json") => env.BUDGET.get(key, type),
  put: () => Promise.reject(new Error(marker)),
} as unknown as KVNamespace;

describe("what the log keeps of a device", () => {
  let authority: TestRoot;
  beforeAll(async () => {
    authority = await makeRoot();
  });

  it("keeps the key id out of a failed migration and a failed confirmation", async () => {
    const device = await seedDevice();
    const record = JSON.parse((await env.BUDGET.get(`device:${device.keyId}`))!) as object;
    await env.BUDGET.put(`device:${device.keyId}`, JSON.stringify({ ...record, counter: 0 }));
    await openSession(env, device.keyId);
    const body = JSON.stringify(decideBody);
    const headers = await assertionHeaders(device, { path: "/v1/decide", body, counter: 1 });
    stubUpstream({ body: jevReply });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      jsonRequest("/v1/decide", body, headers),
      { ...attestEnv(authority), BUDGET: failingPut },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(output).toContain("migrate device record Error < ");
    expect(output).toContain("confirm session Error < ");
    expect(output).not.toContain(device.keyId);
    expect(output).not.toContain(marker);
  });
});

describe("errorSite", () => {
  const withStack = (message: string, stack: unknown) => {
    const e = new Error(message);
    Object.defineProperty(e, "stack", { value: stack });
    return e;
  };

  it("leaves a message with embedded frame-like lines out", () => {
    const message = `first ${marker}\n    at ${marker} words\n    at fake (file.js:1:2)`;
    const site = errorSite(new Error(message));
    expect(site).not.toContain(marker);
    expect(site).not.toContain("fake");
    expect(site).toMatch(/^Error < .*:\d+:\d+/);
  });

  it("returns the name alone when the stack does not start with the message", () => {
    const e = withStack(`two ${marker}`, "Error: one\n    at fake (file.js:1:2)");
    expect(errorSite(e)).toBe("Error");
  });

  it("logs a name only when it is a known one", () => {
    const hostile = new DOMException("x", "Hostile-Name-From-Input");
    const renamed = new Error("x");
    Object.defineProperty(renamed, "name", { value: `Secret${marker}` });
    expect(errorSite(hostile)).toMatch(/^Error( <|$)/);
    expect(errorSite(hostile)).not.toContain("Hostile");
    expect(errorSite(renamed)).toMatch(/^Error( <|$)/);
    expect(errorSite(renamed)).not.toContain(marker);
    expect(errorSite(new DOMException("x", "TimeoutError"))).toMatch(/^TimeoutError/);
  });

  it("does not throw on a stack that is not a string or whose getter throws", () => {
    const broken = new Error(marker);
    Object.defineProperty(broken, "stack", {
      get: () => {
        throw new Error(marker);
      },
    });
    expect(errorSite(withStack("x", 42))).toBe("Error");
    expect(errorSite(broken)).toBe("error");
    expect(errorSite({ stack: "x" })).toBe("non-error");
  });

  it("still answers the 500 when the uncaught error's stack is hostile", async () => {
    const throwing = (error: Error) =>
      ({
        ...env,
        PROVIDER_BUDGET: {
          getByName: () => {
            throw error;
          },
        },
      }) as unknown as Env;
    const getter = new Error(marker);
    Object.defineProperty(getter, "stack", {
      get: () => {
        throw new Error(marker);
      },
    });
    const answer = async (error: Error) => {
      const res = await call("/v1/decide", decideBody, throwing(error));
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    const plain = await answer(new Error("plain"));
    expect(plain).toMatchObject({ status: 500, body: '{"error":"internal"}' });
    expect(await answer(withStack(marker, 42))).toEqual(plain);
    expect(await answer(getter)).toEqual(plain);
    expect(output).not.toContain(marker);
  });
});

describe("a stream that fails after its headers", () => {
  const points: { blobs: string[]; doubles: number[]; indexes: string[] }[] = [];
  const recording = {
    ...env,
    REQUESTS: { writeDataPoint: (p: (typeof points)[number]) => void points.push(p) },
  } as Env;
  const streamLines = () => output.split("\n").filter((line) => line.includes('"event":"stream"'));
  const failing = (first: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(first);
      },
      pull(controller) {
        controller.error(new Error(marker));
      },
    });

  beforeEach(() => void (points.length = 0));

  it("logs one stream line and one point for /v1/phrase", async () => {
    const opening = sonnetStream(shortSentence).split("\n\n").slice(0, 4).join("\n\n") + "\n\n";
    stubUpstream({
      body: failing(new TextEncoder().encode(opening)),
      headers: { "content-type": "text/event-stream" },
    });
    const res = await call("/v1/phrase", phraseBody, recording, { accept: "text/event-stream" });
    expect(res.status).toBe(200);
    await res.text();
    const lines = streamLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      event: "stream",
      route: "/v1/phrase",
      outcome: "failed",
      provider: "anthropic",
      version: expect.any(String),
    });
    expect(output).not.toContain(marker);
    const point = points.find((p) => p.blobs[1] === "stream");
    expect(point).toEqual({
      indexes: ["/v1/phrase"],
      blobs: ["/v1/phrase", "stream", "failed", "anthropic", expect.any(String)],
      doubles: [0, 0, 0],
    });
  });

  it("logs one stream line and one point for /v1/speak", async () => {
    stubUpstream({
      body: failing(new Uint8Array([1, 2, 3])),
      headers: { "content-type": "audio/mpeg" },
    });
    const res = await call("/v1/speak", speakBody, recording);
    expect(res.status).toBe(200);
    await res.arrayBuffer().catch(() => undefined);
    const lines = streamLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      route: "/v1/speak",
      outcome: "failed",
      provider: "elevenlabs",
    });
    expect(output).not.toContain(marker);
    expect(points.filter((p) => p.blobs[1] === "stream")).toHaveLength(1);
  });

  it("logs nothing for a /v1/phrase stream the client cancels", async () => {
    const chunks = sonnetStream(shortSentence)
      .split("\n\n")
      .filter(Boolean)
      .map((chunk) => new TextEncoder().encode(chunk + "\n\n"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    stubUpstream({
      body: new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const chunk of chunks.slice(0, 4)) controller.enqueue(chunk);
          await gate;
          for (const chunk of chunks.slice(4)) controller.enqueue(chunk);
          controller.close();
        },
      }),
      headers: { "content-type": "text/event-stream" },
    });
    const device = { "x-device": "cancel", accept: "text/event-stream" };
    const ctx = createExecutionContext();
    await worker.fetch(jsonRequest("/v1/session/start", {}, device), recording, ctx);
    const res = await worker.fetch(jsonRequest("/v1/phrase", phraseBody, device), recording, ctx);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    release();
    await waitOnExecutionContext(ctx);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(streamLines()).toHaveLength(0);
    expect(output).not.toContain("phrase stream failed");
    expect(points.filter((p) => p.blobs[1] === "stream")).toHaveLength(0);
  });

  it("logs nothing for a /v1/speak stream the client cancels", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    stubUpstream({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        async pull(controller) {
          await gate;
          controller.enqueue(new Uint8Array([4]));
        },
      }),
      headers: { "content-type": "audio/mpeg" },
    });
    const res = await call("/v1/speak", speakBody, recording);
    const reader = res.body!.getReader();
    await reader.read();
    const pending = reader.read().catch(() => undefined);
    await reader.cancel();
    release();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(streamLines()).toHaveLength(0);
    expect(points.filter((p) => p.blobs[1] === "stream")).toHaveLength(0);
  });
});
