import { pino } from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  // Never log secret material, even by accident.
  redact: {
    paths: ['*.password', '*.apiKey', '*.value', '*.secret', '*.token', 'req.headers.cookie'],
    censor: '[redacted]',
  },
});

export type Logger = typeof logger;
