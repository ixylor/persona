/** Optional structured logger for browser client lifecycle events. */
export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}
/** Console logger that defaults to warning level and never receives secrets. */
export function createLogger(debug = false): Logger {
  const prefix = '[ixylor-persona]';
  return {
    debug: (message, context) => {
      if (debug) console.debug(prefix, message, context);
    },
    info: (message, context) => {
      if (debug) console.info(prefix, message, context);
    },
    warn: (message, context) => {
      console.warn(prefix, message, context);
    },
    error: (message, context) => {
      console.error(prefix, message, context);
    },
  };
}
