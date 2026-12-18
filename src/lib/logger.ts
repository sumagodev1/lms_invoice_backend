import pino from 'pino';
import { env } from '../config/env';

/* One logger. Passwords, tokens and credentials are never logged (redacted if they slip into an object). */
export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: ['password', '*.password', 'token', '*.token', 'credentials', '*.credentials', 'req.headers.authorization'],
    censor: '[redacted]',
  },
  ...(env.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
});
