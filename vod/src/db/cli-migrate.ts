import { runMigrations } from './migrate.ts';
import { logger } from '../logger.ts';

runMigrations()
  .then(() => { logger.info('migrações concluídas'); process.exit(0); })
  .catch((e) => { logger.error(e, 'falha nas migrações'); process.exit(1); });