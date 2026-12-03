import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { charge, routeProvider } from "../src/budget";
import worker from "../src/index";
import { assertionHeaders, makeRoot, type TestRoot } from "./appattest";
import { jsonRequest, openSession, origin } from "./request";
import { decideBody, jevReply, stubUpstream } from "./upstream";
import { attestEnv, seedDevice, wipeStorage } from "./workers";

type Line = Record<string, unknown>;
type Point = { indexes: string[]; blobs: string[]; doubles: number[] };

let lines: string[];
let points: Point[];
const dataset = { writeDataPoint: (p: Point) => void points.push(p) };

beforeEach(async () => {
  await wipeStorage();
  lines = [];
  points = [];
  const keep = (...args: unknown[]) => {
    for (const a of args)
      if (typeof a === "string" && a.startsWith('{"event":"request"')) lines.push(a);
  };
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
});

afterEach(() => vi.restoreAllMocks());

const withDataset = { ...env, REQUESTS: dataset } as Env;

const send = async (request: Request, testEnv: Env = withDataset) => {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};

const open = (device: string) => send(jsonRequest("/v1/session/start", {}, { "x-device": device }));

const only = () => {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as Line;
};

const lastPoint = () => {
  expect(points).toHaveLength(1);
  return points[0];
};

describe("request line", () => {
  it("logs a success", async () => {
    const res = await send(new Request(`${origin}/v1/config`));
    expect(res.status).toBe(200);
    expect(only()).toEqual({
      event: "request",
      route: "/v1/config",
      method: "GET",
      status: 200,
      outcome: "ok",
      durationMs: expect.any(Number),
      version: expect.any(String),
    });
  });

  it("logs a 404 as unmatched", async () => {
    expect((await send(new Request(`${origin}/nope`))).status).toBe(404);
    expect(only()).toMatchObject({ route: "unmatched", status: 404, outcome: "not found" });
  });

  it("logs a 405 against the route", async () => {
    const res = await send(new Request(`${origin}/v1/config`, { method: "POST" }));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect(only()).toMatchObject({
      route: "/v1/config",
      method: "POST",
      status: 405,
      outcome: "method not allowed",
    });
  });

  it("logs a 405 on a guarded route with its provider", async () => {
    const res = await send(new Request(`${origin}/v1/decide`));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(only()).toMatchObject({ route: "/v1/decide", status: 405, provider: "jev" });
  });

  it("logs a 422 with the provider of the route", async () => {
    await open("t422");
    lines.length = 0;
    const res = await send(jsonRequest("/v1/decide", { state: 1 }, { "x-device": "t422" }));
    expect(res.status).toBe(422);
    const line = only();
    expect(line).toMatchObject({
      route: "/v1/decide",
      status: 422,
      outcome: "invalid",
      provider: "jev",
    });
    expect(line).not.toHaveProperty("upstreamStatus");
  });

  it("logs a provider 502 with its status", async () => {
    await open("t502");
    lines.length = 0;
    stubUpstream({ status: 500, body: { error: "model crashed" } });
    const res = await send(jsonRequest("/v1/decide", decideBody, { "x-device": "t502" }));
    vi.unstubAllGlobals();
    expect(res.status).toBe(502);
    expect(only()).toMatchObject({
      route: "/v1/decide",
      status: 502,
      outcome: "jev",
      provider: "jev",
      upstreamStatus: 500,
    });
  });

  it("logs a budget 503", async () => {
    await open("t503");
    await charge(env, "ledger", "jev", 20_000_000);
    lines.length = 0;
    const res = await send(jsonRequest("/v1/decide", decideBody, { "x-device": "t503" }));
    expect(res.status).toBe(503);
    expect(only()).toMatchObject({ status: 503, outcome: "budget", provider: "jev" });
  });

  it("logs the provider each guarded route's own guard names", async () => {
    await open("tprov");
    await charge(env, "ledger", "jev", 20_000_000);
    await charge(env, "ledger", "anthropic", 5_000_000);
    await charge(env, "ledger", "elevenlabs", 20_000);
    expect(Object.keys(routeProvider).sort()).toEqual([
      "/v1/compact",
      "/v1/decide",
      "/v1/notes",
      "/v1/phrase",
      "/v1/speak",
    ]);
    for (const [path, provider] of Object.entries(routeProvider)) {
      lines.length = 0;
      const res = await send(jsonRequest(path, {}, { "x-device": "tprov" }));
      expect(res.status, path).toBe(503);
      expect(((await res.json()) as { provider: string }).provider).toBe(provider);
      expect(only(), path).toMatchObject({ route: path, outcome: "budget", provider });
    }
  });

  it("logs an uncaught throw as a 500 internal", async () => {
    await open("t500");
    lines.length = 0;
    const broken = { ...withDataset, PROVIDER_BUDGET: undefined } as unknown as Env;
    const res = await send(jsonRequest("/v1/decide", decideBody, { "x-device": "t500" }), broken);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect(only()).toMatchObject({ status: 500, outcome: "internal", provider: "jev" });
  });

  it("keeps a path with odd content out of the line", async () => {
    const path = "/v1/decide/Zm9vYmFy%20secret%0A?token=hunter2";
    const res = await send(
      new Request(`${origin}${path}`, { method: "PROPFIND", headers: { "x-device": "hunter2" } }),
    );
    expect(res.status).toBe(404);
    const line = only();
    expect(line).toMatchObject({ route: "unmatched", method: "other" });
    for (const needle of ["Zm9vYmFy", "secret", "token", "hunter2", "PROPFIND"]) {
      expect(lines[0]).not.toContain(needle);
    }
    expect(JSON.stringify(lastPoint())).not.toContain("hunter2");
  });
});

describe("a signed request", () => {
  let authority: TestRoot;
  beforeAll(async () => {
    authority = await makeRoot();
  });

  it("leaves the key identifier and the body out of the line and the point", async () => {
    const device = await seedDevice();
    await openSession(env, device.keyId);
    const text = "I keep going back and forth about leaving my job at Hartwell";
    const body = JSON.stringify({ ...decideBody, recentTranscript: [{ text, start: 1, end: 2 }] });
    const headers = await assertionHeaders(device, { path: "/v1/decide", body, counter: 1 });
    stubUpstream({ body: jevReply });
    const res = await send(
      jsonRequest("/v1/decide", body, { ...headers, "cf-connecting-ip": "203.0.113.77" }),
      { ...attestEnv(authority), REQUESTS: dataset } as Env,
    );
    vi.unstubAllGlobals();
    expect(res.status).toBe(200);
    expect(only()).toMatchObject({
      route: "/v1/decide",
      status: 200,
      outcome: "ok",
      provider: "jev",
    });

    const everything = lines[0] + JSON.stringify(lastPoint());
    const secrets = [
      device.keyId,
      headers["x-assertion"],
      "203.0.113.77",
      "Hartwell",
      "going back and forth",
    ];
    for (const secret of secrets) expect(everything).not.toContain(secret);
    for (let i = 0; i + 12 <= body.length; i += 6) {
      expect(everything).not.toContain(body.slice(i, i + 12));
    }
  });
});

describe("request data point", () => {
  it("writes one point with the line's values", async () => {
    await open("tpoint");
    points.length = 0;
    lines.length = 0;
    stubUpstream({ status: 500, body: {} });
    await send(jsonRequest("/v1/decide", decideBody, { "x-device": "tpoint" }));
    vi.unstubAllGlobals();
    const line = only();
    expect(lastPoint()).toEqual({
      indexes: ["/v1/decide"],
      blobs: ["/v1/decide", "POST", "jev", "jev", line.version],
      doubles: [502, line.durationMs, 500],
    });
  });

  it("writes zero and empty for what a request does not have", async () => {
    await send(new Request(`${origin}/nope`));
    expect(lastPoint()).toEqual({
      indexes: ["unmatched"],
      blobs: ["unmatched", "GET", "not found", "", expect.any(String)],
      doubles: [404, expect.any(Number), 0],
    });
  });

  it("writes one point for each request", async () => {
    await send(new Request(`${origin}/v1/config`));
    await send(new Request(`${origin}/nope`));
    expect(points).toHaveLength(2);
  });

  it("runs with the real binding", async () => {
    const res = await send(new Request(`${origin}/v1/config`), env);
    expect(res.status).toBe(200);
    expect(only()).toMatchObject({ outcome: "ok" });
  });

  it("answers the same when the dataset throws, is missing, or the line cannot be built", async () => {
    const plain = await send(new Request(`${origin}/v1/config`));
    const expected = {
      status: plain.status,
      headers: [...plain.headers],
      body: await plain.text(),
    };
    const throwing = {
      ...env,
      REQUESTS: {
        writeDataPoint: () => {
          throw new Error("boom");
        },
      },
    } as Env;
    const missing = { ...env, REQUESTS: undefined } as unknown as Env;
    const unbuildable = { ...env };
    Object.defineProperty(unbuildable, "CF_VERSION_METADATA", {
      get: () => {
        throw new Error("no metadata");
      },
    });
    for (const testEnv of [throwing, missing, unbuildable]) {
      lines.length = 0;
      const res = await send(new Request(`${origin}/v1/config`), testEnv);
      expect({
        status: res.status,
        headers: [...res.headers],
        body: await res.text(),
      }).toEqual(expected);
    }
  });
});
