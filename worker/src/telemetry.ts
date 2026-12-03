import { HttpError } from "./http";
import type { Provider } from "./budget";

const providers: Record<string, Provider> = {
  "/v1/decide": "jev",
  "/v1/compact": "anthropic",
  "/v1/phrase": "anthropic",
  "/v1/notes": "anthropic",
  "/v1/speak": "elevenlabs",
};

const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export type RequestRecord = {
  route: string | undefined;
  method: string;
  response: Response;
  failure: unknown;
  started: number;
};

const outcomeOf = ({ response, failure }: Pick<RequestRecord, "response" | "failure">) => {
  if (failure === undefined) return response.ok ? "ok" : "error";
  if (!(failure instanceof HttpError)) return "internal";
  return typeof failure.body.error === "string" ? failure.body.error.slice(0, 64) : "error";
};

/** The status a provider answered with when the 502 is `upstreamFailure`'s. */
const upstreamStatusOf = (failure: unknown) => {
  if (!(failure instanceof HttpError) || failure.status !== 502) return undefined;
  const { status, detail } = failure.body;
  return detail === "upstream error" && typeof status === "number" ? status : undefined;
};

/**
 * One JSON line and one Analytics Engine point for a finished request. Only constants and
 * numbers go in: the route key, a known method, the status, the outcome code, the provider.
 * Nothing here can throw into the response.
 */
export function record(env: Env, request: RequestRecord): void {
  try {
    const route = request.route ?? "unmatched";
    const method = methods.has(request.method) ? request.method : "other";
    const status = request.response.status;
    const outcome = outcomeOf(request);
    const provider = request.route ? providers[request.route] : undefined;
    const upstreamStatus = upstreamStatusOf(request.failure);
    const durationMs = Date.now() - request.started;
    const version = env.CF_VERSION_METADATA?.id;

    const line = JSON.stringify({
      event: "request",
      route,
      method,
      status,
      outcome,
      provider,
      upstreamStatus,
      durationMs,
      version,
    });
    if (status >= 500) console.error(line);
    else console.log(line);

    env.REQUESTS?.writeDataPoint({
      indexes: [route],
      blobs: [route, method, outcome, provider ?? "", version ?? ""],
      doubles: [status, durationMs, upstreamStatus ?? 0],
    });
  } catch (e) {
    console.error("telemetry", e instanceof Error ? e.message : "failed");
  }
}
