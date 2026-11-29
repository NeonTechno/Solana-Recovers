/**
 * Structured JSON logging with mandatory redaction.
 *
 * Every line is a single JSON object: timestamp, severity, service, operation,
 * error code, environment, request/correlation id and a SANITIZED context.
 * Values whose keys look secret-like (keys, seeds, tokens, authorization
 * headers, environment variables) are removed before serialization. Only
 * redacted context is ever logged; raw error objects are reduced to their
 * code and a generic message class.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  requestId?: string;
  operation?: string;
  errorCode?: string;
  durationMs?: number;
  retryCount?: number;
  /** public on-chain identifiers are safe to log */
  signature?: string;
  context?: Record<string, unknown>;
}

const SECRET_KEY_PATTERN = /key|secret|token|seed|phrase|password|credential|authorization|cookie/i;

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => redactValue(entry, depth + 1));
  }
  if (value && typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        redacted[k] = "[redacted]";
      } else {
        redacted[k] = redactValue(v, depth + 1);
      }
    }
    return redacted;
  }
  if (typeof value === "string" && value.length > 500) {
    return value.slice(0, 500) + "…";
  }
  return value;
}

/** Reduces an unknown thrown value to safe, non-secret diagnostics. */
export function describeError(error: unknown): { errorCode: string; messageClass: string } {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    const name = (error as { name?: unknown }).name;
    return {
      errorCode: typeof code === "string" ? code : typeof name === "string" ? name : "unknown_error",
      // Never log raw messages: they can embed URLs, headers or payloads.
      messageClass: error instanceof Error ? error.constructor.name : "thrown_value",
    };
  }
  return { errorCode: "unknown_error", messageClass: "thrown_value" };
}

export interface Logger {
  log(level: LogLevel, message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export function createLogger(service: string, environment: string): Logger {
  const write = (level: LogLevel, message: string, fields?: LogFields): void => {
    const { errorCode, messageClass } =
      fields?.errorCode === undefined && fields?.context?.error !== undefined
        ? describeError(fields.context.error)
        : { errorCode: fields?.errorCode, messageClass: undefined as string | undefined };
    const line = {
      time: new Date().toISOString(),
      level,
      service,
      env: environment,
      message,
      requestId: fields?.requestId,
      operation: fields?.operation,
      errorCode: fields?.errorCode ?? errorCode,
      errorClass: messageClass,
      durationMs: fields?.durationMs,
      retryCount: fields?.retryCount,
      signature: fields?.signature,
      context: fields?.context ? redactValue(fields.context) : undefined,
    };
    process.stdout.write(`${JSON.stringify(line)}\n`);
  };
  return {
    log: write,
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
