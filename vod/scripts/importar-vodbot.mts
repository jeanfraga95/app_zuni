#!/usr/bin/env node
// Importa o acervo do sistema antigo (/root/vodbot) para o banco do sistema novo
// SEM re-upload: os arquivos já estão no Telegram; registramos só o vinculo
// (chat_id + message_id) e o app toca via MTProto.
//
//   npx tsx scripts/importar-vodbot.mts --dry-run
//   npx tsx scripts/importar-vodbot.mts --aplicar
//   npx tsx scripts/importar-vodbot.mts --aplicar --limite 5
//
// Fonte: /root/vodbot/data/media_index.json
// Formato por item: { slug, channel_id, name, size, tgmid? | parts?:[[chat,msg,size],...] }

import { readFileSync } from 'node:fs';
import { q, pool } from '../src/db/client.ts';
import { vlcLink } from '../src/config/config.ts';

const APLICAR = process.argv.includes('--aplicar');
const idxLimite = process.argv.indexOf('--limite');
const LIMITE = idxLimite >= 0 ? Number(process.argv[idxLimite + 1]) : 0;
const INDEX = process.env.MEDIA_INDEX ?? '/root/vodbot/data/media_index.json';

interface Entry {
  slug: string;
  channel_id: number;
  name: string;
  size: number;
  tgmid?: number;
  parts?: Array<[number, number, number]>;
}

function normalizar(t: string): string {
  return t
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Tira etiquetas/poluicao do titulo antigo para a busca na TMDB. */
function limparTitulo(t: string): string {
  return t
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\b(?:dublado|legendado|hd|sd|4k|full)\b[^)]*\)/gi, ' ')
    .replace(/\bT\d{1,2}\s?E\d{1,3}\b/gi, ' ')
    .replace(/[+]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([),.])/g, '$1')
    .trim();
}

/** Detecta serie pelo padrao T1E2 / S01E02 / Temporada N. */
function ehSerie(t: string): boolean {
  return /\bT\d{1,2}\s?E\d{1,3}\b/i.test(t)
    || /\bS\d{1,2}\s?E\d{1,3}\b/i.test(t)
    || /\btemporada\s*\d/i.test(t)
    || /\b\d{1,2}\s?[xX]\s?\d{1,3}\b/.test(t);
}

/** Cada arquivo do item vira uma "parte" no novo esquema. */
function partesDe(e: Entry): Array<{ chat: number; msg: number; size: number; offset: number; last: boolean }> {
  if (e.parts && e.parts.length) {
    let off = 0;
    const arr = e.parts;
    return e.parts.map(([chat, msg, size], i) => {
      const p = { chat, msg, size, offset: off, last: i === arr.length - 1 };
      off += size;
      return p;
    });
  }
  if (e.tgmid != null) {
    return [{ chat: e.channel_id, msg: e.tgmid, size: e.size, offset: 0, last: true }];
  }
  return [];
}

async function main(): Promise<void> {
  const raw = JSON.parse(readFileSync(INDEX, 'utf8')) as Record<string, Entry>;
  let itens = Object.values(raw);
  if (LIMITE > 0) itens = itens.slice(0, LIMITE);
  console.log(`[import] ${itens.length} itens de ${INDEX} (${APLICAR ? 'APLICAR' : 'dry-run'})`);

  let ok = 0;
  let semArquivo = 0;
  const exemplos: string[] = [];

  for (const e of itens) {
    const partes = partesDe(e);
    if (!partes.length) {
      semArquivo++;
      console.warn(`[import] sem arquivo: ${e.slug} ${e.name}`);
      continue;
    }
    const total = partes.reduce((s, p) => s + p.size, 0);
    void total;
    if (!APLICAR) {
      if (exemplos.length < 5) {
        exemplos.push(`  slug=${e.slug}  partes=${partes.length}  ${(total / 1e9).toFixed(2)} GB  ${e.name}`);
      }
      ok++;
      continue;
    }

    const titulo = limparTitulo(e.name).slice(0, 300);
    const serie = ehSerie(e.name);
    const v = await q<{ id: number }>(
      `INSERT INTO videos (title, title_normalized, slug, is_series, status, size_bytes)
       VALUES ($1, $2, $3, $4, 'COMPLETED', $5)
       ON CONFLICT (slug) DO UPDATE SET status='COMPLETED', size_bytes=EXCLUDED.size_bytes,
         title=EXCLUDED.title, title_normalized=EXCLUDED.title_normalized, is_series=EXCLUDED.is_series
       RETURNING id`,
      [titulo, normalizar(titulo), String(e.slug), ehSerie(e.name), total],
    );
    const videoId = v.rows[0].id;

    await q('DELETE FROM telegram_files WHERE video_id = $1', [videoId]);
    for (let i = 0; i < partes.length; i++) {
      const p = partes[i];
      await q(
        `INSERT INTO telegram_files
           (video_id, part_no, chat_id, message_id, file_id, size_bytes, offset_in_video, is_last, status, bot)
         VALUES ($1,$2,$3,$4,'',$5,$6,$7,'UPLOADED','mtproto')`,
        [videoId, i, p.chat, p.msg, p.size, p.offset, p.last],
      );
    }
    ok++;
    if (exemplos.length < 5) exemplos.push(`  ${vlcLink(e.slug)}  (${e.name})`);
  }

  console.log(`[import] ok=${ok} semArquivo=${semArquivo}`);
  for (const l of exemplos) console.log(l);
  await pool.end();
  process.exit(0);
}

main().catch(async (e) => {
  console.error('[import] erro fatal', e);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
