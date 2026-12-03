import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { jsonRequest } from "./request";
import { compactBody, decideBody, haikuReply, jevReply, speakBody, stubUpstream } from "./upstream";
import { wipeStorage } from "./workers";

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

const call = async (path: string, body: unknown, testEnv: Env = env) => {
  const ctx = createExecutionContext();
  const device = { "x-device": "logging" };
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
      headers: { "request-id": "req_01abc" },
    });
    const res = await call("/v1/compact", compactBody);
    expect(res.status).toBe(502);
    expect(output).not.toContain(marker);
    expect(output).toContain('anthropic 400 {"length":');
    expect(output).toContain('"code":"invalid_request_error","requestId":"req_01abc"');
  });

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
