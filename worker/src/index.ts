import "./env";
import { attested } from "./attest/device";
import { guarded, routeProvider } from "./budget";
import { governorConfig } from "./config";
import { withContext } from "./defer";
import { errorSite } from "./diagnostics";
import { HttpError, json, methodNotAllowed, notFound } from "./http";
import { compact } from "./routes/compact";
import { decide } from "./routes/decide";
import { submitEntitlement } from "./routes/entitlement";
import { notesRoute } from "./routes/notes";
import { phrase } from "./routes/phrase";
import { attest, challenge } from "./routes/attest";
import { endSession, startSession } from "./routes/session";
import { speak } from "./routes/speak";
import { record } from "./telemetry";

export { DeviceCounter } from "./attest/counter";
export { ProviderBudget } from "./spend";

type Handler = (request: Request, env: Env) => Promise<Response> | Response;

const routes: Record<string, Partial<Record<string, Handler>>> = {
  "/health": { GET: (_, env) => json({ ok: true, version: env.CF_VERSION_METADATA?.id ?? null }) },
  "/v1/config": { GET: () => json(governorConfig) },
  "/v1/challenge": { GET: challenge },
  "/v1/attest": { POST: attest },
  "/v1/session/start": { POST: attested(startSession) },
  "/v1/session/end": { POST: attested(endSession) },
  "/v1/entitlement": { POST: attested(submitEntitlement) },
  "/v1/decide": { POST: attested(guarded(routeProvider["/v1/decide"], decide)) },
  "/v1/compact": {
    POST: attested(guarded(routeProvider["/v1/compact"], compact, "whole-session")),
  },
  "/v1/phrase": { POST: attested(guarded(routeProvider["/v1/phrase"], phrase)) },
  "/v1/notes": { POST: attested(guarded(routeProvider["/v1/notes"], notesRoute, "whole-session")) },
  "/v1/speak": { POST: attested(guarded(routeProvider["/v1/speak"], speak)) },
};

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const { pathname } = new URL(request.url);
    const route = routes[pathname] ? pathname : undefined;
    let response: Response;
    let failure: unknown;
    try {
      if (!route) throw notFound();
      const handler = routes[route][request.method];
      if (!handler) throw methodNotAllowed(Object.keys(routes[route]).join(", "));
      response = await withContext(ctx, () => handler(request, env));
    } catch (e) {
      failure = e;
      if (e instanceof HttpError) {
        response = e.response();
      } else {
        console.error("uncaught", errorSite(e));
        response = json({ error: "internal" }, 500);
      }
    }
    record(env, { route, method: request.method, response, failure, started });
    return response;
  },
} satisfies ExportedHandler<Env>;
