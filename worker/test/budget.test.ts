import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  charge,
  chargeModel,
  checkBudget,
  checkDeviceBudget,
  checkDeviceRate,
  modelWeight,
  type Provider,
} from "../src/budget";
import { HttpError } from "../src/http";
import worker from "../src/index";
import { checkSession } from "../src/session";
import { jsonRequest, openSession } from "./request";
import { post, sessionsOf, settled, spent, spentBy, wipeStorage } from "./workers";
import { buyMonth, makeStoreChain, type StoreChain } from "./storekit";
import {
  audioBytes,
  compactBody,
  decideBody,
  haikuReply,
  jevReply,
  notesBody,
  opusReply,
  phraseBody,
  sonnetReply,
  speakBody,
  stubUpstream,
  type FakeUpstream,
  type Reply,
} from "./upstream";

const today = new Date().toISOString().slice(0, 10);

const request = (path: string, body: unknown) => jsonRequest(path, body, { "x-device": "direct" });

const start = (device: string) => post("/v1/session/start", {}, { "x-device": device });
const end = (device: string, minutes: number) =>
  post("/v1/session/end", { minutes }, { "x-device": device });

const refused = async (res: Response, reason: string) => {
  expect(res.status).toBe(402);
  expect(await res.json()).toEqual({ error: "no-session", reason });
};

const minuteOf = (now: Date) => Math.floor(now.getTime() / 60_000);

/** Uses `count` of the device's minute, the way admitted requests do. */
const useMinute = async (device: string, count: number, now = new Date()) => {
  for (let i = 0; i < count; i++) await checkDeviceRate(device, env, now);
};

const statusOf = (e: unknown) => (e instanceof HttpError ? e.status : e);

/** Freezes `new Date()` for the test, so its hits and its requests share one minute. */
const freezeClock = (at: Date) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
};

/** The budget objects behind a hook on `add`, for what a charge's write does to the response. */
const budgetsWith = (add: (real: () => Promise<number>) => Promise<number>) =>
  ({
    getByName: (name: string) => {
      const real = env.PROVIDER_BUDGET.getByName(name);
      return {
        spent: (day: string) => real.spent(day),
        add: (day: string, amount: number) => add(() => real.add(day, amount)),
      };
    },
  }) as unknown as Env["PROVIDER_BUDGET"];

let chain: StoreChain;
beforeAll(async () => {
  chain = await makeStoreChain();
});

beforeEach(wipeStorage);
afterEach(settled);

describe("budget", () => {
  it("keeps the default cap when the var is not a positive number", async () => {
    await charge(env, "ledger", "jev", 20_000_000);
    for (const bad of ["abc", "", "-5", "NaN"]) {
      const err = await checkBudget({ ...env, JEV_DAILY_TOKENS: bad }, "jev").catch((e) => e);
      expect(err, bad).toBeInstanceOf(HttpError);
      expect(err.status, bad).toBe(503);
    }
    await expect(
      checkBudget({ ...env, JEV_DAILY_TOKENS: "30000000" }, "jev"),
    ).resolves.toBeUndefined();
  });

  it("adds charges and refuses at the daily cap with a retry time", async () => {
    await charge(env, "ledger", "jev", 1200);
    await charge(env, "ledger", "jev", 800);
    expect(await spent("jev")).toBe(2000);
    await expect(checkBudget(env, "jev")).resolves.toBeUndefined();

    await charge(env, "ledger", "jev", 20_000_000);
    const err = await checkBudget(env, "jev").catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(503);
    expect(err.body.provider).toBe("jev");
    expect(err.body.retryAfter).toBeGreaterThan(0);
    expect(err.body.retryAfter).toBeLessThanOrEqual(24 * 3600);
  });

  it("keeps every charge when many land at once", async () => {
    await Promise.all([
      charge(env, "ledger", "anthropic", 100),
      charge(env, "ledger", "anthropic", 200),
    ]);
    expect(await spent("anthropic")).toBe(300);
    await Promise.all(Array.from({ length: 20 }, () => charge(env, "ledger", "elevenlabs", 1)));
    expect(await spent("elevenlabs")).toBe(20);
  });

  it("weighs tokens by model so the cap is Opus-equivalent, and 5,000,000 is the default", async () => {
    expect(modelWeight("claude-opus-5-5")).toBe(1);
    expect(modelWeight("claude-sonnet-5-5")).toBe(0.5);
    expect(modelWeight("claude-haiku-5-5")).toBe(0.025);
    expect(modelWeight("claude-opus-5-5-20260601")).toBe(1);
    expect(modelWeight("something-new")).toBe(1);

    const usage = { input_tokens: 3000, output_tokens: 1000 };
    await chargeModel(env, "ledger", "claude-haiku-5-5", usage);
    expect(await spent("anthropic")).toBe(100);
    await chargeModel(env, "ledger", "claude-sonnet-5-5", usage);
    expect(await spent("anthropic")).toBe(2100);
    await chargeModel(env, "ledger", "claude-opus-5-5", usage);
    expect(await spent("anthropic")).toBe(6100);

    await charge(env, "ledger", "anthropic", 5_000_000 - 6100 - 1);
    await expect(
      checkBudget({ ...env, ANTHROPIC_DAILY_TOKENS: "" }, "anthropic"),
    ).resolves.toBeUndefined();
    await chargeModel(env, "ledger", "claude-haiku-5-5", { input_tokens: 40, output_tokens: 0 });
    const err = await checkBudget({ ...env, ANTHROPIC_DAILY_TOKENS: "" }, "anthropic").catch(
      (e) => e,
    );
    expect(err.status).toBe(503);
    expect(err.body).toMatchObject({ error: "budget", provider: "anthropic", limit: 5_000_000 });
  });

  it("ignores non-positive charges", async () => {
    await charge(env, "ledger", "anthropic", 0);
    await charge(env, "ledger", "anthropic", -5);
    expect(await spent("anthropic")).toBe(0);
  });

  it("limits one device per minute and leaves others alone", async () => {
    const now = new Date("2026-10-25T10:00:30Z");
    await useMinute("a", 59, now);
    await checkDeviceRate("a", env, now);
    const err = await checkDeviceRate("a", env, now).catch((e) => e);
    expect(err.status).toBe(429);
    expect(err.body.retryAfter).toBe(30);
    await expect(checkDeviceRate("b", env, now)).resolves.toBeUndefined();
  });

  it("admits exactly the limit when ten requests arrive at once", async () => {
    const now = new Date("2026-10-25T10:00:30Z");
    const limited = { ...env, DEVICE_MINUTE_REQUESTS: "5" };
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => checkDeviceRate("burst", limited, now).catch(statusOf)),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(5);
    expect(outcomes.filter((o) => o === 429)).toHaveLength(5);
  });

  it("counts the seconds to midnight: 1 at 23:59:59, 86400 at 00:00:00", async () => {
    const lastSecond = new Date("2026-10-25T23:59:59Z");
    const midnight = new Date("2026-10-26T00:00:00Z");
    await charge(env, "ledger", "jev", 20_000_000, lastSecond);
    const late = await checkBudget(env, "jev", lastSecond).catch((e) => e);
    expect(late.status).toBe(503);
    expect(late.body.retryAfter).toBe(1);
    expect(late.headers).toEqual({ "retry-after": "1" });

    await expect(checkBudget(env, "jev", midnight)).resolves.toBeUndefined();
    await charge(env, "ledger", "jev", 20_000_000, midnight);
    const early = await checkBudget(env, "jev", midnight).catch((e) => e);
    expect(early.body.retryAfter).toBe(86_400);
    expect(early.headers).toEqual({ "retry-after": "86400" });
  });

  it("passes one under the cap and refuses at exactly the cap", async () => {
    await charge(env, "ledger", "elevenlabs", 19_999);
    await expect(checkBudget(env, "elevenlabs")).resolves.toBeUndefined();
    await charge(env, "ledger", "elevenlabs", 1);
    const err = await checkBudget(env, "elevenlabs").catch((e) => e);
    expect(err.status).toBe(503);
    expect(err.body).toEqual({
      error: "budget",
      provider: "elevenlabs",
      used: 20_000,
      limit: 20_000,
      retryAfter: expect.any(Number),
    });
  });

  it("reads each cap from its var", async () => {
    const caps: [Provider, keyof Env][] = [
      ["jev", "JEV_DAILY_TOKENS"],
      ["anthropic", "ANTHROPIC_DAILY_TOKENS"],
      ["elevenlabs", "ELEVENLABS_DAILY_CHARACTERS"],
    ];
    for (const [provider, name] of caps) {
      const capped = { ...env, [name]: "10" };
      await charge(env, "ledger", provider, 9);
      await expect(checkBudget(capped, provider), name).resolves.toBeUndefined();
      await charge(env, "ledger", provider, 1);
      const err = await checkBudget(capped, provider).catch((e) => e);
      expect(err.status, name).toBe(503);
      expect(err.body, name).toMatchObject({ provider, used: 10, limit: 10 });
    }

    const now = new Date("2026-10-25T10:00:30Z");
    const limited = { ...env, DEVICE_MINUTE_REQUESTS: "2" };
    await checkDeviceRate("two", limited, now);
    await checkDeviceRate("two", limited, now);
    const err = await checkDeviceRate("two", limited, now).catch((e) => e);
    expect(err.status).toBe(429);
    expect(err.body).toEqual({ error: "rate", limit: 2, retryAfter: 30 });
  });

  it("tells a rate-limited device to wait 60 seconds at :00 and 1 second at :59", async () => {
    const at = (seconds: string) => new Date(`2026-10-25T10:00:${seconds}Z`);
    await useMinute("edge", 60, at("00"));
    const cases: [string, number][] = [
      ["00", 60],
      ["00.999", 60],
      ["59", 1],
      ["59.999", 1],
    ];
    for (const [seconds, wait] of cases) {
      const err = await checkDeviceRate("edge", env, at(seconds)).catch((e) => e);
      expect(err.status, seconds).toBe(429);
      expect(err.body.retryAfter, seconds).toBe(wait);
      expect(err.headers, seconds).toEqual({ "retry-after": String(wait) });
    }
    const nextMinute = new Date(at("00").getTime() + 60_000);
    await expect(checkDeviceRate("edge", env, nextMinute)).resolves.toBeUndefined();
  });

  it("charges the device's day alongside the provider's, and no other device's", async () => {
    await charge(env, "ledger", "jev", 1200);
    await charge(env, "other", "jev", 5);
    expect(await spent("jev")).toBe(1205);
    expect(await spentBy("ledger", "jev")).toBe(1200);
    expect(await spentBy("other", "jev")).toBe(5);
    expect(await spentBy("ledger", "anthropic")).toBe(0);
  });

  it("refuses a device at its daily cap with 429 until midnight, and leaves others alone", async () => {
    const at = new Date("2026-10-25T18:00:00Z");
    await charge(env, "ledger", "elevenlabs", 5_999, at);
    await expect(checkDeviceBudget("ledger", env, "elevenlabs", at)).resolves.toBeUndefined();
    await charge(env, "ledger", "elevenlabs", 1, at);
    const err = await checkDeviceBudget("ledger", env, "elevenlabs", at).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(429);
    expect(err.body).toEqual({
      error: "device-budget",
      provider: "elevenlabs",
      used: 6_000,
      limit: 6_000,
      retryAfter: 6 * 3600,
    });
    expect(err.headers).toEqual({ "retry-after": String(6 * 3600) });
    await expect(checkDeviceBudget("other", env, "elevenlabs", at)).resolves.toBeUndefined();
    await expect(checkDeviceBudget("ledger", env, "jev", at)).resolves.toBeUndefined();
    const tomorrow = new Date("2026-10-26T00:00:00Z");
    await expect(checkDeviceBudget("ledger", env, "elevenlabs", tomorrow)).resolves.toBeUndefined();
  });

  it("caps each device at 1,500,000 Jev tokens, 100,000 Opus-weighted tokens, and 6,000 characters by default, each from its var", async () => {
    const caps: [Provider, number, keyof Env][] = [
      ["jev", 1_500_000, "DEVICE_DAILY_JEV_TOKENS"],
      ["anthropic", 100_000, "DEVICE_DAILY_ANTHROPIC_TOKENS"],
      ["elevenlabs", 6_000, "DEVICE_DAILY_ELEVENLABS_CHARACTERS"],
    ];
    for (const [provider, limit, name] of caps) {
      await charge(env, "ledger", provider, limit - 1);
      await expect(checkDeviceBudget("ledger", env, provider), name).resolves.toBeUndefined();
      await charge(env, "ledger", provider, 1);
      const err = await checkDeviceBudget("ledger", env, provider).catch((e) => e);
      expect(err.status, name).toBe(429);
      expect(err.body, name).toMatchObject({ provider, used: limit, limit });
      const raised = { ...env, [name]: String(limit + 1) };
      await expect(checkDeviceBudget("ledger", raised, provider), name).resolves.toBeUndefined();
      await expect(checkBudget(env, provider), name).resolves.toBeUndefined();
    }
  });

  it("drops the days before the one a charge lands on", async () => {
    const saturday = new Date("2026-10-24T12:00:00Z");
    const sunday = new Date("2026-10-25T12:00:00Z");
    await charge(env, "ledger", "jev", 5, saturday);
    expect(await spent("jev", "2026-10-24")).toBe(5);
    await charge(env, "ledger", "jev", 7, sunday);
    expect(await spent("jev", "2026-10-25")).toBe(7);
    expect(await spent("jev", "2026-10-24")).toBe(0);
  });
});

describe("guarded routes", () => {
  let upstream: FakeUpstream;
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("charges Jev input tokens from the response", async () => {
    upstream = stubUpstream({ body: { ...jevReply, usage: { input_tokens: 1211 } } });
    await start("charge");
    const res = await post("/v1/decide", decideBody, { "x-device": "charge" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { usage: { jevInputTokens: number } };
    expect(body.usage.jevInputTokens).toBe(1211);
    await expect.poll(() => spent("jev")).toBe(1211);
    expect(upstream.pending()).toBe(0);
  });

  it("answers before the charge lands and settles it in waitUntil", async () => {
    upstream = stubUpstream({ body: { ...jevReply, usage: { input_tokens: 1211 } } });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let adds = 0;
    const budgets = budgetsWith(async (real) => {
      adds += 1;
      await held;
      return real();
    });
    const testEnv = { ...env, PROVIDER_BUDGET: budgets };
    const ctx = createExecutionContext();
    await worker.fetch(request("/v1/session/start", {}), testEnv, ctx);
    const res = await worker.fetch(request("/v1/decide", decideBody), testEnv, ctx);
    expect(res.status).toBe(200);
    expect(adds).toBe(1);
    expect(await spent("jev")).toBe(0);
    release();
    await waitOnExecutionContext(ctx);
    expect(await spent("jev")).toBe(1211);
  });

  it("logs a charge the object refuses and keeps the 200", async () => {
    upstream = stubUpstream({ body: jevReply });
    const budgets = budgetsWith(() => Promise.reject(new Error("storage failed")));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const testEnv = { ...env, PROVIDER_BUDGET: budgets };
    const ctx = createExecutionContext();
    await worker.fetch(request("/v1/session/start", {}), testEnv, ctx);
    const res = await worker.fetch(request("/v1/decide", decideBody), testEnv, ctx);
    expect(res.status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(logged).toHaveBeenCalledWith(`charge jev ${today}`, expect.stringContaining("Error"));
    logged.mockRestore();
  });

  it("refuses before calling upstream once the cap is reached", async () => {
    await charge(env, "ledger", "jev", 20_000_000);
    upstream = stubUpstream();
    await start("capped");
    const res = await post("/v1/decide", decideBody, { "x-device": "capped" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(((await res.json()) as { error: string }).error).toBe("budget");
  });

  it("charges the device's day from a route and refuses it at its cap before calling upstream", async () => {
    upstream = stubUpstream({ body: audioBytes, headers: { "content-type": "audio/mpeg" } });
    await start("spender");
    await start("neighbour");
    await charge(env, "spender", "elevenlabs", 6_000 - speakBody.text.length);
    const res = await post("/v1/speak", speakBody, { "x-device": "spender" });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await expect.poll(() => spentBy("spender", "elevenlabs")).toBe(6_000);
    expect(upstream.pending()).toBe(0);
    const refused = await post("/v1/speak", speakBody, { "x-device": "spender" });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await refused.json()).toMatchObject({
      error: "device-budget",
      provider: "elevenlabs",
      used: 6_000,
      limit: 6_000,
    });
    upstream = stubUpstream({ body: audioBytes, headers: { "content-type": "audio/mpeg" } });
    expect((await post("/v1/speak", speakBody, { "x-device": "neighbour" })).status).toBe(200);
    expect(upstream.pending()).toBe(0);
  });

  it("returns 429 once a device has used its minute", async () => {
    freezeClock(new Date("2026-10-25T10:00:30Z"));
    await useMinute("busy", 59);
    upstream = stubUpstream({ body: jevReply });
    await start("busy");
    expect((await post("/v1/decide", decideBody, { "x-device": "busy" })).status).toBe(200);
    const res = await post("/v1/decide", decideBody, { "x-device": "busy" });
    expect(res.status).toBe(429);
    expect(upstream.pending()).toBe(0);
  });

  it("serves exactly the limit when ten requests arrive at once", async () => {
    freezeClock(new Date("2026-10-25T10:00:30Z"));
    await useMinute("burst", 55);
    upstream = stubUpstream(...Array.from({ length: 5 }, () => ({ body: jevReply })));
    await start("burst");
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post("/v1/decide", decideBody, { "x-device": "burst" })),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429, 429, 429, 429]);
    expect(upstream.pending()).toBe(0);
  });
});

describe("session gate", () => {
  let upstream: FakeUpstream;
  const expectUpstream = (...replies: Reply[]) => {
    upstream = stubUpstream(...replies);
  };
  const device = { "x-device": "gated" };
  const audioReply = (): Reply => ({ body: audioBytes, headers: { "content-type": "audio/mpeg" } });
  afterEach(() => {
    expect(upstream.pending()).toBe(0);
    vi.unstubAllGlobals();
  });

  it("lets a provider call through once the device has started a session", async () => {
    expectUpstream({ body: jevReply });
    expect(await (await start("gated")).json()).toMatchObject({ allowed: true, free: true });
    expect((await post("/v1/decide", decideBody, device)).status).toBe(200);
  });

  it("counts a free session at its first provider call and never again", async () => {
    expectUpstream({ body: jevReply }, { body: haikuReply });
    await start("gated");
    expect(await sessionsOf("gated")).toBe(0);
    expect((await post("/v1/decide", decideBody, device)).status).toBe(200);
    await expect.poll(() => sessionsOf("gated")).toBe(1);
    expect((await post("/v1/compact", compactBody, device)).status).toBe(200);
    expect((await end("gated", 1)).status).toBe(204);
    expect(await sessionsOf("gated")).toBe(1);
    expect(await (await start("gated")).json()).toMatchObject({ remainingFree: 1 });
  });

  it("answers 402 not-started with no session, before the rate counter moves", async () => {
    expectUpstream();
    await refused(await post("/v1/decide", decideBody, device), "not-started");
    await refused(await post("/v1/notes", notesBody, device), "not-started");
    expect(await env.DEVICE_COUNTER.getByName("gated").hit(minuteOf(new Date()), 1)).toBe(true);
  });

  it("refuses the fourth free start of the month, and the calls after it, with free-used", async () => {
    expectUpstream({ body: jevReply });
    for (let i = 0; i < 3; i++) {
      expect(await (await start("gated")).json()).toMatchObject({ allowed: true });
      expect((await end("gated", 1)).status).toBe(204);
    }
    expect(await (await start("gated")).json()).toEqual({
      allowed: false,
      reason: "free-exhausted",
    });
    await refused(await post("/v1/decide", decideBody, device), "free-used");
    await refused(await post("/v1/compact", compactBody, device), "free-used");
    expect((await post("/v1/decide", decideBody, { "x-device": "other" })).status).toBe(402);
    await start("other");
    expect((await post("/v1/decide", decideBody, { "x-device": "other" })).status).toBe(200);
  });

  it("never refuses a paid device, whose starts count nothing", async () => {
    expectUpstream({ body: jevReply }, { body: jevReply });
    expect((await buyMonth("gated", chain, env)).status).toBe(200);
    expect((await post("/v1/decide", decideBody, device)).status).toBe(200);
    for (let i = 0; i < 4; i++) {
      expect(await (await start("gated")).json()).toEqual({ allowed: true, free: false });
    }
    expect(await sessionsOf("gated")).toBe(0);
    expect((await post("/v1/decide", decideBody, device)).status).toBe(200);
  });

  it("stops prompts at the allowance and keeps the whole-session routes running", async () => {
    expectUpstream();
    const opened = new Date("2026-10-25T10:00:00Z");
    await openSession(env, "gated", opened);
    const at = (minutes: number) => new Date(opened.getTime() + minutes * 60_000);
    await expect(checkSession("gated", env, "prompt-minutes", at(19.99))).resolves.toBeUndefined();
    const err = await checkSession("gated", env, "prompt-minutes", at(20)).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(402);
    expect(err.body).toEqual({ error: "no-session", reason: "minutes-used" });
    await expect(checkSession("gated", env, "whole-session", at(180))).resolves.toBeUndefined();

    await buyMonth("paid", chain, env, opened.getTime());
    await openSession(env, "paid", opened);
    await expect(checkSession("paid", env, "prompt-minutes", at(180))).resolves.toBeUndefined();
  });

  it("answers minutes-used on decide, phrase, and speak, and still serves compact and notes", async () => {
    expectUpstream({ body: haikuReply }, { body: opusReply() });
    const longAgo = new Date("2026-01-01T00:00:00Z");
    await openSession(env, "gated", longAgo);
    await refused(await post("/v1/decide", decideBody, device), "minutes-used");
    await refused(await post("/v1/phrase", phraseBody, device), "minutes-used");
    await refused(await post("/v1/speak", speakBody, device), "minutes-used");
    expect((await post("/v1/compact", compactBody, device)).status).toBe(200);
    expect((await post("/v1/notes", notesBody, device)).status).toBe(200);
    expect((await end("gated", 20)).status).toBe(204);
    expectUpstream({ body: sonnetReply("Which part is unclear?") }, audioReply());
    await start("gated");
    expect((await post("/v1/phrase", phraseBody, device)).status).toBe(200);
    expect((await post("/v1/speak", speakBody, device)).status).toBe(200);
  });
});

describe("notes once a session", () => {
  let upstream: FakeUpstream;
  const device = { "x-device": "noted" };
  const notes = () => post("/v1/notes", notesBody, device);
  afterEach(() => {
    expect(upstream.pending()).toBe(0);
    vi.unstubAllGlobals();
  });

  it("answers the second call for a session with 409 and asks Opus once", async () => {
    upstream = stubUpstream({ body: opusReply() });
    await start("noted");
    expect((await notes()).status).toBe(200);
    const again = await notes();
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "notes-written" });
    expect(upstream.requests).toHaveLength(1);
  });

  it("lets one of five calls landing together reach Opus", async () => {
    upstream = stubUpstream({ body: opusReply() });
    await start("noted");
    const responses = await Promise.all(Array.from({ length: 5 }, notes));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(upstream.requests).toHaveLength(1);
  });

  it("keeps the call for a body it refuses, and gives the next session its own", async () => {
    upstream = stubUpstream({ body: opusReply() }, { body: opusReply() });
    await start("noted");
    expect((await post("/v1/notes", {}, device)).status).toBe(422);
    expect((await notes()).status).toBe(200);
    expect((await notes()).status).toBe(409);
    expect((await end("noted", 2)).status).toBe(204);
    await start("noted");
    expect((await notes()).status).toBe(200);
    expect((await notes()).status).toBe(409);
  });

  it("needs an open session on a paid device too, then takes its one call the same way", async () => {
    upstream = stubUpstream({ body: jevReply }, { body: opusReply() }, { body: opusReply() });
    expect((await buyMonth("noted", chain, env)).status).toBe(200);
    await refused(await notes(), "not-started");
    expect((await post("/v1/decide", decideBody, device)).status).toBe(200);
    expect(await (await start("noted")).json()).toEqual({ allowed: true, free: false });
    expect((await notes()).status).toBe(200);
    expect((await notes()).status).toBe(409);
    expect((await end("noted", 5)).status).toBe(204);
    await start("noted");
    expect((await notes()).status).toBe(200);
    expect(upstream.requests).toHaveLength(3);
  });
});
