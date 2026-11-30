import pino from 'pino';
import { logLevel } from './config/config.ts';

export const logger = pino({
  level: logLevel,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  transport: {
    target: 'pino/file',
    options: { destination: 1 },
  },
});