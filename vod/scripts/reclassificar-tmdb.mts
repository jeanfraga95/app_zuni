#!/usr/bin/env node
// Reclassifica filmes e séries já enviados com o gênero REAL da TMDB.
//
// Por que: a única escrita em video_categories vinha do `group-title` da playlist
// de origem (importer.ts:148) — e esse group_title nem era salvo. Resultado
// medido: 45% do acervo em "Ação" (Aladdin, Hércules incluídos) e 92,7% dos
// filmes com UMA categoria só. A TMDB devolve os gêneros oficiais, vários por filme.
//
//   npx tsx scripts/reclassificar-tmdb.mts              # dry-run, SÓ filmes
//   npx tsx scripts/reclassificar-tmdb.mts --aplicar    # grava nos filmes
//   npx tsx scripts/reclassificar-tmdb.mts --incluir-series  # só se pedir
//   npx tsx scripts/reclassificar-tmdb.mts --aplicar --notificar
//
// Regras de segurança:
//  - só casa title+year com score >= 62; o resto NÃO é classificado (revisão humana)
//  - etiquetas (legendados, 4k, nacionais...) nunca são mexidas
//  - backup de todos os vinculos antes de gravar

import { writeFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { q, pool } from '../src/db/client.ts';
import { generosTmdb, separarTituloAno } from '../src/services/tmdb.ts';
import { chaveTmdb, chaveMascarada, chaveFonte } from '../src/services/tmdb.ts';
import { config } from '../src/config/config.ts';

const APLICAR = process.argv.includes('--aplicar');
const NOTIFICAR = process.argv.includes('--notificar');
// Decisão operacional: SÉRIES mantêm a categoria da M3U (separada por
// plataforma de streaming — Netflix, Amazon, Dorama...). A TMDB é só para
// FILMES. Por isso o padrão já é só-filmes: a flag --incluir-series existe
// justamente para alguém ter que querer mudar isso de propósito.
const INCLUIR_SERIES = process.argv.includes('--incluir-series');
const CONC = Number(process.env.CONC ?? 4);
const ARQ_SEM_MATCH = '/var/lib/vod/reclassificar-sem-match.log';
const ARQ_BK = '/var/lib/vod/reclassificar-backup.json';

// Etiquetas/especiais: não são gênero, nunca são mexidas.
const MANTER_SEMPRE = new Set([
  'legendados', '4k', 'nacionais', 'natalino', 'religiosos', 'cinema',
  'pedidos', 'lancamentos', 'novela', 'dramas_curtas', 'adultos',
]);

function aviso(texto: string): void {
  if (!NOTIFICAR) return;
  const chat = String(config.adminTgId || process.env.ADMIN_TG_ID || '');
  if (!chat) return;
  spawn('/usr/bin/node', ['--experimental-strip-types', '-e', `
    import { sendTextMessage } from './src/services/telegramApi.ts';
    sendTextMessage(${chat}, ${JSON.stringify(texto)}).then(()=>process.exit(0)).catch(()=>process.exit(1));
  `], { cwd: '/root/vod', env: process.env, stdio: 'ignore', detached: true }).unref();
}

async function principal() {
  const inicio = Date.now();
  const chave = await chaveTmdb();
  if (!chave) {
    console.error('[reclass] sem chave TMDB — use /tmdb no bot ou defina TMDB_API_KEY');
    await pool.end();
    process.exit(1);
  }
  console.log(`[reclass] ${APLICAR ? 'APLICANDO' : 'DRY-RUN'} | chave=${chaveMascarada(chave)} fonte=${await chaveFonte()} conc=${CONC}`);

  const filtro = INCLUIR_SERIES ? '' : 'AND v.is_series = false';
  const vids = (await q(
    `SELECT v.id, v.title, v.is_series FROM videos v
      WHERE v.status='COMPLETED' ${filtro}
        AND NOT EXISTS (
          SELECT 1 FROM m3u_items i WHERE i.video_id = v.id
            AND upper(i.raw_group) ~ 'ADULTO|XXX')
      ORDER BY v.id`,
  )).rows as any[];
  console.log(`[reclass] ${vids.length} títulos${INCLUIR_SERIES ? ' (filmes + séries)' : ' (só filmes — séries mantêm a plataforma da M3U)'}`);

  const idsCat = new Map<string, number>();
  for (const c of (await q('SELECT id, slug, kind FROM categories')).rows as any[]) {
    idsCat.set(`${c.slug}|${c.kind}`, c.id);
  }

  mkdirSync('/var/lib/vod', { recursive: true });
  const atual = (await q(
    `SELECT vc.video_id, vc.category_id, c.slug FROM video_categories vc
      JOIN categories c ON c.id=vc.category_id`,
  )).rows as any[];
  writeFileSync(ARQ_BK, JSON.stringify({ em: new Date().toISOString(), linhas: atual }));
  console.log(`[reclass] backup de ${atual.length} vinculos em ${ARQ_BK}`);

  const semMatch: string[] = [];
  const semGenero: string[] = [];
  const foraDeCasa: string[] = [];
  const cont: Record<string, number> = {};
  let alterados = 0, iguais = 0, i = 0;

  const um = async () => {
    for (;;) {
      const idx = i++;
      if (idx >= vids.length) return;
      const v = vids[idx];
      try {
        const g = await generosTmdb(v.title || '');

        if (!g.casou) {
          semMatch.push(`${v.id}\t${v.is_series ? 'S' : 'M'}\t${v.title}\t"${separarTituloAno(v.title || '').ano ?? '?'}"`);
          continue;
        }
        if (!g.slugs.length) {
          semGenero.push(`${v.id}\t${v.is_series ? 'S' : 'M'}\t${v.title}\tTMDB:${g.titulo}\t${g.fora.length ? g.fora.join(' + ') : 'sem genero'}`);
          continue;
        }
        if (g.fora.length) foraDeCasa.push(`${v.title}: ${g.fora.join(' + ')} (nao temos categoria)`);

        const hoje = (await q(
          `SELECT c.slug FROM video_categories vc JOIN categories c ON c.id=vc.category_id
            WHERE vc.video_id=$1`, [v.id],
        )).rows as any[];
        const hojeSlug = hoje.map((x: any) => x.slug);
        const manter = hojeSlug.filter((s: string) => MANTER_SEMPRE.has(s));
        const hojeGenero = hojeSlug.filter((s: string) => !MANTER_SEMPRE.has(s));

        const novo = [...new Set([...g.slugs, ...manter])].sort();
        if (novo.join(',') === hojeSlug.slice().sort().join(',')) { iguais++; continue; }
        alterados++;
        for (const s of novo) cont[s] = (cont[s] ?? 0) + 1;

        if (APLICAR) {
          const kind = v.is_series ? 's' : 'm';
          // sai dos gêneros antigos que não valem mais; etiquetas ficam
          const remover = hojeGenero.filter((s: string) => !MANTER_SEMPRE.has(s));
          if (remover.length) {
            await q(
              `DELETE FROM video_categories WHERE video_id=$1 AND category_id IN
                 (SELECT id FROM categories WHERE slug = ANY($2) AND kind = ANY($3))`,
              [v.id, remover, [kind, 'm', 's']],
            );
          }
          for (const slug of novo) {
            let id = idsCat.get(`${slug}|${kind}`);
            if (!id) {
              const ins = await q<{ id: number }>(
                `INSERT INTO categories (slug, name, kind) VALUES ($1,$2,$3)
                 ON CONFLICT (slug, kind) DO UPDATE SET name=EXCLUDED.name RETURNING id`,
                [slug, slug, kind],
              );
              id = ins.rows[0].id;
              idsCat.set(`${slug}|${kind}`, id);
            }
            await q(
              `INSERT INTO video_categories (video_id, category_id) VALUES ($1,$2)
               ON CONFLICT DO NOTHING`, [v.id, id],
            );
          }
        }

        if (idx > 0 && idx % 100 === 0) {
          const taxa = idx / ((Date.now() - inicio) / 1000 || 1);
          console.log(`[reclass] ${idx}/${vids.length} alterados=${alterados} iguais=${iguais} semMatch=${semMatch.length} eta=${Math.round((vids.length - idx) / taxa / 60)}min`);
        }
      } catch (e) {
        semMatch.push(`${v.id}\t${v.title}\terro:${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONC }, um));

  const dist = Object.entries(cont).sort((a, b) => b[1] - a[1])
    .map(([s, n]) => `   ${String(n).padStart(5)}  ${s}`).join('\n');

  console.log('\n================ RESULTADO ================');
  console.log(` títulos analisados : ${vids.length}`);
  console.log(` alterados          : ${alterados} ${APLICAR ? '(gravados)' : '(previa)'}`);
  console.log(` já corretos        : ${iguais}`);
  console.log(` sem match seguro   : ${semMatch.length}`);
  console.log(` TMDB sem gênero    : ${semGenero.length}`);
  console.log(` nova distribuição:\n${dist || '   (nenhuma)'}`);

  if (semMatch.length) writeFileSync(ARQ_SEM_MATCH, semMatch.join('\n') + '\n');
  if (semGenero.length) writeFileSync(`${ARQ_SEM_MATCH}.semgenero`, semGenero.join('\n') + '\n');
  if (foraDeCasa.length) writeFileSync(`${ARQ_SEM_MATCH}.fora`, [...new Set(foraDeCasa)].join('\n') + '\n');
  console.log(` detalhes em ${ARQ_SEM_MATCH}*`);

  if (NOTIFICAR) {
    const detalhe =
      semMatch.length ? `\n⚠️ ${semMatch.length} sem match — em revisão (${ARQ_SEM_MATCH})` : '\n✅ todos casaram';
    aviso(
      `🎬 *Acervo recategorizado com a TMDB*\n\n` +
      `Títulos: ${vids.length}\n` +
      `Alterados: ${alterados}${APLICAR ? '' : ' (prévia)'}\n` +
      `Já corretos: ${iguais}${detalhe}\n\n` +
      `Nova distribuição:\n\`\`\`\n${dist}\n\`\`\``,
    );
  }

  await pool.end();
  process.exit(0);
}

principal().catch(async (e) => {
  console.error('[reclass] erro fatal', e);
  aviso(`❌ *Recategorização falhou*\n\n\`${(e as Error).message}\``);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
