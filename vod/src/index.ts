import { buildApp } from './app.ts';
import { config } from './config/config.ts';
import { logger } from './logger.ts';
import { checkDb, q } from './db/client.ts';
import { runMigrations } from './db/migrate.ts';
import { startBot } from './bot.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Rede de segurança do processo. Uma parte do vídeo que falha NÃO pode derrubar
// o player inteiro: o Node encerra em qualquer unhandledRejection, e foi exatamente
// isso que matou a API (NRestarts=6) quando uma das 6 leituras paralelas do CDN
// respondeu 404 — as outras cinco ficaram sem await e a rejeição delas derrubou
// tudo. Aqui a falha é registrada e o processo continua no ar.
process.on('unhandledRejection', (motivo) => {
  logger.error({ err: motivo instanceof Error ? motivo.message : String(motivo) }, 'unhandledRejection contida');
});
process.on('uncaughtException', (erro) => {
  logger.fatal({ err: erro.message, stack: erro.stack }, 'uncaughtException contida; a API continua no ar');
});

// O bot sobe em segundo plano e nao derruba a API: um token invalido ou uma
// falha passageira do Telegram nao podem tirar o catalogo nem o player do ar.
// As tentativas sao espacadas porque o getUpdates retorna 409 enquanto ha outro
// processo com o mesmo token, e martelar o Telegram piora o flood control.
async function subirBotComRetry() {
  for (let tentativa = 1; ; tentativa++) {
    try {
      await startBot();
      return;
    } catch (e) {
      const err = (e as Error).message;
      logger.error({ err, tentativa }, 'bot nao subiu; a API continua no ar');
      if (tentativa >= 10) {
        logger.error({ tentativas: tentativa }, 'desistindo de subir o bot; so a API e o player ficaram disponiveis');
        return;
      }
      await sleep(Math.min(60_000, 5_000 * 2 ** (tentativa - 1)));
    }
  }
}

async function main() {
  await checkDb();
  // Schema sempre conferido na subida: numa VPS nova (ou depois de restaurar um
  // backup antigo) o banco pode nao ter as tabelas, e o primeiro SELECT ja
  // derrubaria o servico. runMigrations e idempotente e protegido por lock.
  await runMigrations();

  // Garante um usuário admin para o painel web (não paga assinatura).
  try {
    const bcrypt = await import('bcrypt');
    const adminPass = process.env.ADMIN_WEB_PASS ?? 'admin123';
    const ex = await q(`SELECT id FROM web_users WHERE email = $1`, ['admin@admin.com']);
    if (!ex.rows[0]) {
      const hash = await bcrypt.default.hash(adminPass, 10);
      await q(
        `INSERT INTO web_users (email, password_hash, name, email_verified, is_admin) VALUES ($1, $2, $3, TRUE, TRUE)`,
        ['admin@admin.com', hash, 'Admin'],
      );
      logger.info({ email: 'admin@admin.com' }, 'usuário admin web criado');
    } else {
      await q(`UPDATE web_users SET is_admin = TRUE, email_verified = TRUE WHERE email = $1`, ['admin@admin.com']);
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'seed admin web falhou');
  }

  // A importação de M3U roda NO PROCESSO da API. Se a API for reiniciada no
  // meio, o job fica RUNNING e a fonte IMPORTING para sempre. Limpa o resíduo e
  // libera a trava do Redis antes de aceitar importação nova.
  //
  // SÓ na VPS principal: a cooperativa compartilha o mesmo Postgres/Redis e,
  // ao reiniciar, cancelaria uma importação legítima que está rodando aqui.
  if (config.workerHost === 'principal') {
    await q(
      `UPDATE import_jobs
          SET status = 'CANCELLED', error = 'importação interrompida pelo reinício da API', ended_at = now()
        WHERE status = 'RUNNING'`,
    ).catch((e: unknown) => logger.warn({ err: (e as Error).message }, 'limpeza de import_jobs falhou'));
    await q(
      `UPDATE m3u_sources s
          SET status = 'ERROR', error = 'importação interrompida pelo reinício da API'
        WHERE s.status = 'IMPORTING'
          AND NOT EXISTS (SELECT 1 FROM import_jobs j WHERE j.source_id = s.id AND j.status = 'RUNNING')`,
    ).catch((e: unknown) => logger.warn({ err: (e as Error).message }, 'limpeza de m3u_sources falhou'));
    const { getRedis } = await import('./queue/queues.ts');
    await getRedis().del('vod:import:lock').catch(() => undefined);
  }

  const app = await buildApp();
  await app.listen({ port: config.appPort, host: '127.0.0.1' });
  logger.info({ port: config.appPort }, 'API VOD no ar');

  if (config.botEnabled) {
    void subirBotComRetry();
  }
}

main().catch(async (e) => {
  logger.error({ err: (e as Error).message }, 'falha ao iniciar API');
  process.exit(1);
});