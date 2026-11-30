/**
 * Reprocessa uma categoria concluída.
 *
 * Uso (o bot chama em segundo plano):
 *   node --experimental-strip-types scripts/reprocessar-categoria.mts <category_id>
 *
 * Faz, nesta ordem:
 *  1. reimporta as playlists ATIVAS da categoria (novas temporadas/episódios
 *     entram como PENDING e o dedup evita duplicar o que já existe);
 *  2. devolve os FAILED sem parte enviada para PENDING (attempts=0) e retoma
 *     por UPLOAD os que já têm parte no Telegram (sem reenviar o que subiu);
 *  3. coloca a categoria na frente da fila e avisa o admin no Telegram.
 *
 * Nunca apaga vídeo, nunca apaga parte enviada e nunca toca em legendados.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { q } from '../src/db/client.ts';
import { config } from '../src/config/config.ts';
import { enqueue } from '../src/queue/queues.ts';
import { importM3U } from '../src/services/importer.ts';
import { definirPrioridade } from '../src/services/playlists.ts';
import { gravarCategoriaAtual } from '../src/services/categoriaFila.ts';
import { sendTextMessage } from '../src/services/telegramApi.ts';

const RAIZ = '/root/vod';
const id = Number(process.argv[2]);

async function notificar(texto: string): Promise<void> {
  try {
    await sendTextMessage(config.adminTgId, texto);
  } catch (e) {
    console.warn('[reprocesso] não consegui avisar no Telegram:', (e as Error).message);
  }
}

async function main(): Promise<void> {
  if (!Number.isFinite(id) || id <= 0) throw new Error('category_id inválido');

  const cat = await q<{ id: string; slug: string; name: string; kind: string }>(
    `SELECT id, slug, name, kind FROM categories WHERE id = $1`,
    [id],
  );
  if (!cat.rows[0]) throw new Error(`categoria ${id} não encontrada`);
  const c = cat.rows[0];
  const categoryId = Number(c.id);

  const fontes = await q<{ id: string; nome: string | null; url: string | null }>(
    `SELECT DISTINCT s.id, s.name AS nome, s.url
       FROM m3u_sources s
       JOIN m3u_items mi ON mi.source_id = s.id
       JOIN videos v ON v.id = mi.video_id
       JOIN video_categories vc ON vc.video_id = v.id
      WHERE vc.category_id = $1 AND s.active = true
      ORDER BY s.id`,
    [categoryId],
  );

  let reimportadas = 0;
  let itensNovos = 0;
  const errosImport: string[] = [];

  for (const f of fontes.rows) {
    const url = f.url ?? '';
    try {
      if (/^https?:\/\//i.test(url)) {
        const r = await importM3U(url, { name: f.nome ?? undefined });
        reimportadas++;
        itensNovos += r.added;
      } else if (url.startsWith('file://local:')) {
        const nome = url.slice('file://local:'.length);
        let content: string | null = null;
        for (const base of [RAIZ, join(RAIZ, 'data')]) {
          try {
            content = await readFile(join(base, nome), 'utf8');
            break;
          } catch {
            /* tenta o próximo diretório */
          }
        }
        if (!content) {
          errosImport.push(`playlist local "${nome}" não está nesta VPS`);
          continue;
        }
        const r = await importM3U(url, { name: f.nome ?? nome, content });
        reimportadas++;
        itensNovos += r.added;
      } else {
        errosImport.push(`fonte ${f.id}: URL não reimportável`);
      }
    } catch (e) {
      errosImport.push(`fonte ${f.id}: ${(e as Error).message.slice(0, 140)}`);
    }
  }

  // FAILED elegíveis da categoria. Legendados ficam de fora. Vídeo sem nenhuma
  // playlist ativa não é reativado (a playlist foi desativada de propósito).
  const falhos = await q<{
    id: string;
    uploaded: string;
    worker_host: string | null;
  }>(
    `SELECT v.id,
            (SELECT count(*) FROM telegram_files tf
              WHERE tf.video_id = v.id AND tf.status = 'UPLOADED')::int AS uploaded,
            v.worker_host
       FROM videos v
       JOIN video_categories vc ON vc.video_id = v.id
      WHERE vc.category_id = $1
        AND v.status = 'FAILED'
        AND (v.title NOT ILIKE '%[L]%' AND v.title NOT ILIKE '% L%' AND v.title NOT ILIKE '% L')
        AND (NOT EXISTS (SELECT 1 FROM m3u_items mi WHERE mi.video_id = v.id)
             OR EXISTS (SELECT 1 FROM m3u_items mi
                         JOIN m3u_sources s ON s.id = mi.source_id
                        WHERE mi.video_id = v.id AND s.active = true))`,
    [categoryId],
  );

  let paraDownload = 0;
  let paraUpload = 0;
  for (const row of falhos.rows) {
    const videoId = Number(row.id);
    if (Number(row.uploaded) > 0) {
      // Já há parte no Telegram: só retoma o upload, sem rebaixar para PENDING
      // (isso apagaria as partes locais e obrigaria a baixar de novo).
      await q(`UPDATE videos SET status = 'PROCESSED', error = NULL, updated_at = now() WHERE id = $1`, [videoId]);
      await enqueue('UPLOAD', { videoId, worker: row.worker_host ?? config.workerHost }, 1);
      paraUpload++;
    } else {
      await q(
        `UPDATE videos SET status = 'PENDING', attempts = 0, error = NULL, worker_host = NULL, updated_at = now()
          WHERE id = $1`,
        [videoId],
      );
      paraDownload++;
    }
  }

  const prio = await definirPrioridade(c.slug, c.kind === 's' ? 's' : 'm');
  await gravarCategoriaAtual({
    category_id: categoryId,
    slug: c.slug,
    name: c.name,
    kind: c.kind,
  });

  const texto =
    `♻️ *Reprocesso concluído: ${c.name}*\n\n` +
    `Playlists reimportadas: *${reimportadas}*\n` +
    `Itens novos encontrados: *${itensNovos}*\n` +
    `FAILED → download: *${paraDownload}*\n` +
    `FAILED → retomada de upload: *${paraUpload}*\n` +
    (prio ? `Categoria priorizada: *${prio.name}*\n` : '') +
    (errosImport.length ? `\n⚠️ ${errosImport.slice(0, 4).join('\n⚠️ ')}\n` : '');
  await notificar(texto);
  console.log(`[reprocesso] categoria ${categoryId}: ${texto.replace(/\n/g, ' | ')}`);
}

main().catch(async (e) => {
  const msg = (e as Error).message;
  console.error('[reprocesso] falha:', msg);
  await notificar(`❌ *Falha no reprocesso* da categoria ${id}\n\n${msg.slice(0, 300)}`);
  process.exit(1);
});
