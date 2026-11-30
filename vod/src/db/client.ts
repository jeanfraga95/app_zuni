import pg from 'pg';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => logger.error({ err }, 'erro inesperado na pool do postgres'));

export async function checkDb(): Promise<void> {
  const { rows } = await pool.query('SELECT 1 AS ok');
  if (rows[0]?.ok !== 1) throw new Error('postgres não responde');
}

export function q<T extends pg.QueryResultRow = pg.QueryResult>(text: string, params?: unknown[]): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as never[]);
}