import { pino, type DestinationStream, type Logger } from 'pino';
import type { Environment, LogLevel } from '../config/env.ts';

const REDACT_PATHS = [
  'password',
  'secret',
  'token',
  'apiKey',
  'authorization',
  '*.password',
  '*.secret',
  '*.token',
  '*.apiKey',
  '*.authorization',
  'req.headers.authorization',
  'req.headers.cookie',
];

export interface LoggerSettings {
  readonly service: string;
  readonly version: string;
  readonly environment: Environment;
  readonly level: LogLevel;
}

/**
 * Create the structured JSON logger used by the application shell. Field
 * redaction is defense in depth; callers must still avoid logging secrets.
 */
export function createLogger(settings: LoggerSettings, destination?: DestinationStream): Logger {
  const options = {
    level: settings.level,
    base: {
      service: settings.service,
      version: settings.version,
      environment: settings.environment,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...REDACT_PATHS],
      censor: '[redacted]',
    },
    formatters: {
      level(label: string) {
        return { level: label };
      },
    },
  };

  return destination === undefined ? pino(options) : pino(options, destination);
}
