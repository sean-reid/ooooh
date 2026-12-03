import { errorSite } from "./diagnostics";
import { HttpError } from "./http";
import { routeProvider } from "./budget";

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

type Point = { indexes: string[]; blobs: string[]; doubles: number[] };

const emit = (env: Env, line: object, failed: boolean, point: Point) => {
  const text = JSON.stringify(line);
  if (failed) console.error(text);
  else console.log(text);
  env.REQUESTS?.writeDataPoint(point);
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
    const provider = routeProvider[request.route as keyof typeof routeProvider];
    const upstreamStatus = upstreamStatusOf(request.failure);
    const durationMs = Date.now() - request.started;
    const version = env.CF_VERSION_METADATA?.id;

    emit(
      env,
      {
        event: "request",
        route,
        method,
        status,
        outcome,
        provider,
        upstreamStatus,
        durationMs,
        version,
      },
      status >= 500,
      {
        indexes: [route],
        blobs: [route, method, outcome, provider ?? "", version ?? ""],
        doubles: [status, durationMs, upstreamStatus ?? 0],
      },
    );
  } catch (e) {
    console.error("telemetry", errorSite(e));
  }
}

/** A streaming route that failed after its headers went out as a 200. The point has status 0 and method "stream". */
export function streamFailed(env: Env, route: keyof typeof routeProvider): void {
  try {
    const provider = routeProvider[route];
    const version = env.CF_VERSION_METADATA?.id;
    emit(env, { event: "stream", route, outcome: "failed", provider, version }, true, {
      indexes: [route],
      blobs: [route, "stream", "failed", provider, version ?? ""],
      doubles: [0, 0, 0],
    });
  } catch (e) {
    console.error("telemetry", errorSite(e));
  }
}
