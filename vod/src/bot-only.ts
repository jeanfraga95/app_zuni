import { config } from './config/config.ts';
import { logger } from './logger.ts';
import { checkDb } from './db/client.ts';
import { runMigrations } from './db/migrate.ts';
import { startBot } from './bot.ts';

process.on('unhandledRejection', (motivo) => {
  logger.error({ err: motivo instanceof Error ? motivo.message : String(motivo) }, 'unhandledRejection contida');
});
process.on('uncaughtException', (erro) => {
  logger.fatal({ err: erro.message, stack: erro.stack }, 'uncaughtException contida');
});

async function main() {
  await checkDb();
  await runMigrations();
  await startBot();
  logger.info('bot-only: bot iniciado');
}

main().catch((e) => {
  logger.error({ err: (e as Error).message }, 'falha ao iniciar bot-only');
  process.exit(1);
});