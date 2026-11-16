import pino from "pino";

export type Logger = pino.Logger;

export function createLogger(level: string): Logger {
  return pino({
    level,
    // Never let credentials reach logs, even by accident.
    redact: { paths: ["req.headers.authorization", "headers.authorization", "apiKey", "*.apiKey"], censor: "[redacted]" },
  });
}
