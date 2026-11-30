import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pool } from './client.ts';
import { logger } from '../logger.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '../../migrations');

// Trava do Postgres: a API e o worker sobem ao mesmo tempo pelo systemd e os
// dois tentariam aplicar a mesma migracao. Sem a trava, um "relation already
// exists" derrubaria os dois servicos numa instalacao nova.
const LOCK_ID = 918_273_645;

export async function runMigrations(): Promise<void> {
  if (!existsSync(MIGRATIONS_DIR)) {
    // Sem migrations/, o schema nao existe e tudo quebra na primeira query.
    // Falhar aqui e muito melhor do que derrubar o servico depois.
    throw new Error(
      `pasta de migrations nao encontrada em ${MIGRATIONS_DIR}. ` +
        'O instalador precisa copia-la junto com o src/.',
    );
  }

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);

    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const { rows } = await client.query<{ name: string }>('SELECT name FROM _migrations');
    const applied = new Set(rows.map((r) => r.name));
    const novas = files.filter((f) => !applied.has(f));

    if (novas.length === 0) {
      logger.debug({ total: files.length }, 'schema ja atualizado');
      return;
    }

    const fsMod = await import('node:fs/promises');
    for (const file of novas) {
      const content = await fsMod.readFile(join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(content);
        await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        logger.info({ migration: file }, 'migração aplicada');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}