/** What a log line may say about a failure: names, codes, sizes, and places, never message text. */
export type ReplyFacts = { length: number; code?: string | null; requestId?: string | null };

const codePattern = /^[a-z0-9_.-]{1,64}$/;

export const safeCode = (value: unknown): string | undefined =>
  typeof value === "string" && codePattern.test(value) ? value : undefined;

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

/** The error's name and its top stack frames; the message can quote input, so it stays out. */
export const errorSite = (e: unknown): string => {
  if (!(e instanceof Error)) return "non-error";
  const frames = (e.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 3)
    .map((line) => line.trim().slice(3));
  return [e.name, ...frames].join(" < ");
};
