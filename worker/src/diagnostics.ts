/** What a log line may say about a failure: names, codes, sizes, and places, never message text. */
export type ReplyFacts = { length: number; code?: string | null; requestId?: string | null };

const codePattern = /^[a-z0-9_.-]{1,64}$/;

const requestIdPattern = /^req_[A-Za-z0-9]{1,64}$/;

const matching = (pattern: RegExp, value: unknown) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

export const safeCode = (value: unknown): string | undefined => matching(codePattern, value);

export const safeRequestId = (value: unknown): string | undefined =>
  matching(requestIdPattern, value);

/** The reply's size, and its `code` or `error.code` when the reply is JSON and the value is a plain code. */
export const replyFacts = (text: string): ReplyFacts => {
  let code: string | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const top = parsed as { code?: unknown; error?: { code?: unknown } | null };
      code = safeCode(top.code) ?? safeCode(top.error?.code);
    }
  } catch {
    code = undefined;
  }
  return { length: text.length, code };
};

const knownNames = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "InvalidStateError",
  "DataCloneError",
  "NotFoundError",
  "NotSupportedError",
  "OperationError",
  "QuotaExceededError",
  "SecurityError",
  "AnthropicError",
  "APIError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "APIUserAbortError",
  "BadRequestError",
  "AuthenticationError",
  "PermissionDeniedError",
  "ConflictError",
  "UnprocessableEntityError",
  "RateLimitError",
  "InternalServerError",
  "HttpError",
  "ValidationError",
  "AssertionError",
]);
const framePattern = /^\s+at .+:\d+:\d+\)?$/;

/**
 * The error's name and its top stack frames. The message can quote input, so it is cut from the
 * stack first, and a stack that does not start with it yields the name alone. Never throws.
 */
export const errorSite = (e: unknown): string => {
  try {
    if (!(e instanceof Error)) return "non-error";
    const name = knownNames.has(e.name) ? e.name : "Error";
    const { stack } = e;
    const head = e.message ? `${e.name}: ${e.message}` : e.name;
    if (typeof stack !== "string" || !stack.startsWith(head)) return name;
    const frames = stack
      .slice(head.length)
      .split("\n")
      .filter((line) => framePattern.test(line))
      .slice(0, 3)
      .map((line) => line.trim().slice(3));
    return [name, ...frames].join(" < ");
  } catch {
    return "error";
  }
};
