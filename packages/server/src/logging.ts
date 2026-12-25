/** Structured logs that never carry user text, request bodies or secrets. */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Fields of a log entry, with the names the JSON logs use (`session_id`, `provider`, ...). */
export type LogFields = Readonly<Record<string, unknown>>;

/** Where the SDK writes its logs. A `console`, `pino` or `winston` logger can be adapted to it. */
export interface Logger {
  /** `message` is a stable event name, for example `provider.stop.failed`. */
  log(level: LogLevel, message: string, fields: LogFields): void;
}

const LEVELS: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_NAMES: Readonly<Record<LogLevel, string>> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
};

/**
 * Extra fields copied into the output: identifiers, counters and durations only. An allowlist, so
 * user text, request bodies and secrets passed as a field can never reach the logs.
 */
const SAFE_FIELDS = [
  'generation_id',
  'llm',
  'kind',
  'status',
  'released',
  'from_llm',
  'to_llm',
  'sticky',
  'failures',
  'cooldown_s',
  'tried',
  'reason',
  'error_class',
  'try_number',
  'hook',
  'turn_id',
  'first_token_ms',
  'total_ms',
  'commit_to_brain_ms',
  'status_code',
  'session_ids',
  'count',
  'lines',
] as const;

/** A text field is kept only if it looks like an identifier, never like free text. */
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

function isSafe(value: unknown): boolean {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return TOKEN.test(value);
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string' && TOKEN.test(item))
  );
}

function safeFields(fields: LogFields): Record<string, unknown> {
  return Object.fromEntries(
    SAFE_FIELDS.filter((key) => isSafe(fields[key])).map((key) => [key, fields[key]]),
  );
}

/** One log entry as a JSON object, without anything sensitive. */
export function jsonEntry(level: LogLevel, message: string, fields: LogFields): string {
  return JSON.stringify({
    level: LEVEL_NAMES[level],
    message,
    event: fields.event ?? null,
    session_id: fields.session_id ?? null,
    provider: fields.provider ?? null,
    attempt: fields.attempt ?? null,
    ...safeFields(fields),
  });
}

/** Write entries of `level` and above to standard error, as text or as JSON lines. */
export function consoleLogger(options: { level?: LogLevel; json?: boolean } = {}): Logger {
  const least = LEVELS[options.level ?? 'warn'];
  return {
    log(level, message, fields) {
      if (LEVELS[level] < least) return;
      if (options.json) {
        process.stderr.write(`${jsonEntry(level, message, fields)}\n`);
        return;
      }
      const details = Object.entries({
        session_id: fields.session_id,
        provider: fields.provider,
        ...safeFields(fields),
      })
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => ` ${key}=${String(value)}`)
        .join('');
      process.stderr.write(`ixylor-persona ${LEVEL_NAMES[level]} ${message}${details}\n`);
    },
  };
}

/** Add the event name every entry carries. */
export function logEvent(
  logger: Logger,
  level: LogLevel,
  event: string,
  fields: LogFields = {},
): void {
  try {
    logger.log(level, event, { event, session_id: null, provider: null, attempt: null, ...fields });
  } catch {
    // A log that is full or closed must not end a call, or the process.
  }
}
