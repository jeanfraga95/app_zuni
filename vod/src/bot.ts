import { Bot, InlineKeyboard, type Context } from 'grammy';
import type { InlineKeyboardButton, Message } from 'grammy/types';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { config, vlcLink } from './config/config.ts';
import { logger } from './logger.ts';
import { q } from './db/client.ts';
import { listForPlaylist, listCategories, countForPlaylist, nomeDaCategoria, prioridadeAtiva, listCategoriasComFila, listCategoriasComFilaDaFonte, definirPrioridade, limparPrioridade, listSeasons, listShows, listShowsCategoria, listSeasonsByShow, listEpisodesByShow, countEpisodesByShow, getShow, buscarCandidatos, findShowByTitle, listMovieAvailabilityByCategory, listSeriesAvailabilityByCategory, listSeriesSeasonAvailabilityByCategory, type PlaylistEntry } from './services/playlists.ts';
import { lerCategoriaAtual, gravarCategoriaAtual, lerSerieAtual, gravarSerieAtual } from './services/categoriaFila.ts';
import { listarCategoriasParaReprocesso, detalhesCategoriaParaReprocesso } from './services/reprocessar.ts';
import { upsertVideo, type VideoRow } from './db/repos.ts';
import { normalizeTitleForIdentity, contentKeyHash, dedupKeyOf } from './services/dedup.ts';
import { resolverConsulta, segmentarSeries } from './services/gemini.ts';
import { enqueue, trackJob, getRedis } from './queue/queues.ts';
import { importM3U, assignCategories } from './services/importer.ts';
import { listarFontes, fontePorId, definirPrioridadeFonte, limparPrioridadeFonte, definirFonteAtiva, prioridadeFonteAtiva } from './services/fontes.ts';
import { extrairCanalDoLink, analisarCanalTelegram, importarCanalTelegram, slugSimples, slugCanal, agruparSeriesIA, type ResumoCanal, type CategoriaCanal, type SerieIA } from './services/canalTelegram.ts';
import { getFile, sendDocumentLocal } from './services/telegramApi.ts';
import { gerarBackup, listarBackups, BACKUP_DIR } from './services/backup.ts';

const humano = (b: number): string =>
  b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB`
  : b >= 1048576 ? `${(b / 1048576).toFixed(0)} MB`
  : `${(b / 1024).toFixed(0)} KB`;

/** Resumo padrão de uma importação de M3U (com o que a IA reconheceu como já existente). */
function textoM3U(r: { total: number; added: number; dup: number; iaDup: number }): string {
  let t = `✅ Playlist processada: *${r.total}* itens\n🆕 novos: *${r.added}*\n🔁 duplicados: *${r.dup}*`;
  if (r.iaDup) t += `\n🤖 já existentes (IA): *${r.iaDup}*`;
  return t;
}

const TEXTO_RESTAURACAO = `📋 *O que fazer depois de restaurar o backup*

*1. Telegram Bot API Server*
O sistema depende dele para tocar as partes. Suba o Local Bot API (container) ou o bot-api apontando para o mesmo volume e a mesma API_ID/API_HASH.

*2. Banco e Redis*
\`\`\`sh
docker run -d --name vod-postgres -p 5432:5432 -e POSTGRES_PASSWORD=<senha> postgres:16
docker run -d --name vod-redis -p 6379:6379 redis:7
\`\`\`

*3. Extrair e restaurar o banco*
\`\`\`sh
tar xzf vod-<timestamp>.tar.gz && cd vod-<timestamp>
pg_restore -d <DATABASE_URL> --clean --if-exists banco.dump
\`\`\`

*4. Código e configuração*
\`\`\`sh
cp src.tar.gz /root/vod/ && cd /root/vod && tar xzf src.tar.gz
cp env.backup /root/vod/.env
npm ci
\`\`\`

*5. Ajustar SÓ o que muda de máquina*
No \`.env\`: \`DATABASE_URL\`, \`REDIS_URL\`, \`BOT_API_DATA_HOST\`, \`STORAGE_PARTS_DIR\`, \`DOWNLOAD_DIR\`, \`CACHE_DIR\`.

*Não mexa* em \`BOT_TOKEN\`, \`BOT_TOKEN2\`, \`VOD_DOMAIN\`, \`ADMIN_TG_ID\`, \`TELEGRAM_API_ID/HASH\`, \`TG_STORAGE_CHAT_*\` — o link fixo só funciona se o **domínio e os canais forem os mesmos**.

*6. Subir os serviços*
\`\`\`sh
systemctl enable --now vod-api vod-worker
\`\`\`

*7. Conferir*
Abra no bot: /filmes e /series. Os vídeos que estavam no ar continuam tocando, porque o \`file_id\` de cada parte está no banco restaurado.

_Os bytes dos vídeos não são copiados: eles já vivem no Telegram. O backup guarda a referência, que é o que permite reproduzir._`;

export function buildBot(): Bot {
  const bot = new Bot(config.botToken, {
    client: { apiRoot: config.botApiUrl, timeoutSeconds: 60 },
  });

  // O botão de voltar não carrega o caminho: cada tela já sabe o pai dela
  // (categoria volta ao menu, lista volta às categorias, playlists ao menu).
  // Guardar a origem no callback_data estouraria o limite de 64 bytes com slug.
  // Responde callback queries imediatamente, para o Telegram não travar o
  // botão em 'carregando' enquanto o handler processa (evita cliques perdidos).
  bot.use(async (ctx, next) => {
    const t0 = Date.now();
    if (ctx.callbackQuery) {
      void ctx.answerCallbackQuery().catch(() => undefined);
    }
    try {
      await next();
    } finally {
      const ms = Date.now() - t0;
      if (ms > 1500) {
        const tipo = ctx.callbackQuery?.data ? `cb:${ctx.callbackQuery.data.slice(0, 40)}` : ctx.message?.text ? `msg:${ctx.message.text.slice(0, 30)}` : 'update';
        logger.warn({ ms, tipo }, 'handler lento do bot');
      }
    }
  });

  const MENU_TEXTO = '📺 *VOD Premium*\n\nEscolha uma opção:';
  const menuTeclado = () => new InlineKeyboard()
    .text('🎬 Filmes', 'cat:m')
    .text('📺 Séries', 'cat:s')
    .row()
    .text('🔎 Buscar', 'buscar')
    .text('📋 Playlists', 'playlists')
    .row()
    .text('📂 Priorizar', 'cats')
    .text('♻️ Reprocessar', 'reproc')
    .row()
    .text('🗂 Fontes', 'fontes')
    .row()
    .text('⏸️ Pausar', 'pause')
    .text('▶️ Continuar', 'resume')
    .text('💾 Backup', 'bk');
  const comVoltar = (linhas: InlineKeyboardButton[][]): InlineKeyboardButton[][] =>
    [...linhas, [{ text: '⬅️ Voltar', callback_data: 'menu' }]];

  // ---------- paginação ----------
  const POR_PAGINA = 8;
  // callback_data tem 64 bytes: a busca entra inteira no botão. Além do
  // tamanho, ":" é o separador do callback e quebraria o parse, então vira
  // espaço — o que só ajuda numa busca por título.
  const TERMO_MAX = 32;
  const cortado = (t: string): string => {
    const limpo = t.replace(/:/g, ' ').replace(/\s+/g, ' ').trim();
    return limpo.length > TERMO_MAX ? limpo.slice(0, TERMO_MAX).trim() : limpo;
  };

  const tituloLimpo = (t: string): string =>
    t.replace(/\.[a-z0-9]+$/i, '').replace(/\[[^\]]*\]/g, '').trim();

  const rotulo = (t: string): string => (t.length > 30 ? `${t.slice(0, 29)}…` : t);
  /** Escapa texto vindo do banco para não quebrar o Markdown do Telegram. */
  const escMd = (t: string): string => t.replace(/([_*\[\]()~`>#+\-=|{}.!])/g, '\\$1');

  const paginaDe = (total: number): number => Math.max(1, Math.ceil(total / POR_PAGINA));

  /** Botões dos filmes da página, dois por linha.
   * .Callback em vez de URL: botão de URL abre no navegador embutido do
   *  Telegram, que não reproduz vídeo nem baixa .m3u — o toque parecia não
   *  fazer nada. O id cabe em qualquer callback_data e não depende do slug. */
  const botoesItens = (entradas: PlaylistEntry[]): InlineKeyboardButton[][] => {
    const linhas: InlineKeyboardButton[][] = [];
    for (let i = 0; i < entradas.length; i += 2) {
      linhas.push(entradas.slice(i, i + 2).map((e) => ({
        text: `▶️ ${rotulo(tituloLimpo(e.video.title))}`,
        callback_data: `ver:${e.video.id}`,
      })));
    }
    return linhas;
  };

  // ---------- abrir um título ----------
  bot.callbackQuery(/^ver:(\d+)$/, async (ctx) => {
    const r = await q<VideoRow>(`SELECT * FROM videos WHERE id = $1 AND status = 'COMPLETED'`, [Number(ctx.match[1])]);
    const v = r.rows[0];
    if (!v) {
      await ctx.answerCallbackQuery({ text: 'Título indisponível' });
      return;
    }
    await ctx.answerCallbackQuery();
    const link = vlcLink(v.slug);
    await ctx.reply(
      `*${tituloLimpo(v.title)}*${v.year ? ` (${v.year})` : ''}\n\n🔗 ${link}`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '▶️ Assistir', url: link }],
            [{ text: '⬅️ Voltar', callback_data: 'menu' }],
          ],
        },
      },
    );
  });

  const lista = (entradas: PlaylistEntry[]): string =>
    entradas.map((e, i) => {
      const ano = e.video.year ? ` (${e.video.year})` : '';
      const cat = e.genreName || e.categorySlug || '';
      const status = e.video.status === 'COMPLETED' ? '✅' : e.video.status === 'PENDING' ? '⏳' : e.video.status === 'FAILED' ? '❌' : '🔄';
      const catStr = cat ? ` [${cat}]` : '';
      return `${i + 1}. ${status} *${tituloLimpo(e.video.title)}*${ano}${catStr}`;
    }).join('\n');

  /** Linha ◀️ N/M ▶️. O indicador é botão porque o Telegram exige callback. */
  const linhaNavegar = (prefixo: string, chave: string, pagina: number, totalPaginas: number): InlineKeyboardButton[][] => {
    const nav: InlineKeyboardButton[] = [];
    if (pagina > 1) nav.push({ text: '◀️', callback_data: `${prefixo}:${chave}:${pagina - 1}` });
    nav.push({ text: `${pagina}/${totalPaginas}`, callback_data: 'noop' });
    if (pagina < totalPaginas) nav.push({ text: '▶️', callback_data: `${prefixo}:${chave}:${pagina + 1}` });
    return [nav];
  };

  bot.callbackQuery('noop', (ctx) => ctx.answerCallbackQuery());

  // ---------- busca a partir do menu ----------
  bot.callbackQuery('buscar', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Digite o nome do filme ou da série' });
  });

  // ---------- página de uma categoria ----------
  bot.callbackQuery(/^page:(m|s):([\w-]+):(\d+)$/, async (ctx) => {
    const kind = ctx.match[1] as 'm' | 's';
    const slug = ctx.match[2];
    const total = await countForPlaylist({ kind, categorySlug: slug });
    const totalPaginas = paginaDe(total);
    const pagina = Math.min(Math.max(1, Number(ctx.match[3])), totalPaginas);
    const entradas = await listForPlaylist({ kind, categorySlug: slug, limit: POR_PAGINA, offset: (pagina - 1) * POR_PAGINA });
    const nome = await nomeDaCategoria(kind, slug);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `${nome}\n\n${lista(entradas)}\n\nPágina ${pagina}/${totalPaginas} — ${total} títulos`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            ...botoesItens(entradas),
            ...linhaNavegar('page', `${kind}:${slug}`, pagina, totalPaginas),
            [{ text: '⬅️ Voltar', callback_data: `cat:${kind}` }],
          ],
        },
      },
    );
  });

  // ---------- página de resultados da busca ----------
  bot.callbackQuery(/^busca:([^:]*):(\d+)$/, async (ctx) => {
    const termo = ctx.match[1];
    const total = await countForPlaylist({ search: termo });
    const totalPaginas = paginaDe(total);
    const pagina = Math.min(Math.max(1, Number(ctx.match[2])), totalPaginas);
    const entradas = await listForPlaylist({ search: termo, limit: POR_PAGINA, offset: (pagina - 1) * POR_PAGINA });
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `🔎 *${termo}*\n\n${lista(entradas)}\n\nPágina ${pagina}/${totalPaginas} — ${total} resultados`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            ...botoesItens(entradas),
            ...linhaNavegar('busca', cortado(termo), pagina, totalPaginas),
            [{ text: '⬅️ Voltar', callback_data: 'menu' }],
          ],
        },
      },
    );
  });

  bot.command('start', async (ctx) => {
    await ctx.reply(MENU_TEXTO, {
      parse_mode: 'Markdown',
      reply_markup: menuTeclado(),
    });
  });

  // ---------- categorias pendentes / prioridade ----------
  const CATS_POR_PAGINA = 12;

  /** Uma lista por tipo: filmes e séries nunca aparecem misturados. */
  const telaCategorias = async (kind: 'm' | 's', pagina: number): Promise<{ texto: string; teclado: InlineKeyboardButton[][] }> => {
    const fontePrio = await prioridadeFonteAtiva();
    const [todas, catAtual, prio] = await Promise.all([
      fontePrio ? listCategoriasComFilaDaFonte(fontePrio.id) : listCategoriasComFila(),
      lerCategoriaAtual(),
      prioridadeAtiva(),
    ]);
    const cats = todas.filter((c) => c.kind === kind);
    if (!cats.length) {
      return {
        texto: `✅ Não resta nada para enviar em ${kind === 's' ? 'séries' : 'filmes'}. Tudo no ar!`,
        teclado: [[{ text: '⬅️ Voltar', callback_data: 'cats' }]],
      };
    }
    const paginas = Math.max(1, Math.ceil(cats.length / CATS_POR_PAGINA));
    const atual = Math.min(Math.max(1, pagina), paginas);
    const fatia = cats.slice((atual - 1) * CATS_POR_PAGINA, atual * CATS_POR_PAGINA);
    const tipoNome = kind === 's' ? 'séries' : 'filmes';

    const emProcesso = catAtual ?? prio;
    const ativaCat = emProcesso ? cats.find((c: any) => c.slug === emProcesso.slug && c.kind === emProcesso.kind) : null;
    const progTxt = ativaCat && ativaCat.total > 0
      ? `\n📊 Progresso: ${Math.round((ativaCat.concluidos / ativaCat.total) * 100)}% concluído (${ativaCat.pendentes} restantes de ${ativaCat.total})`
      : '';
    const ehProcesso = (c: { slug: string; kind: string }) =>
      !!emProcesso && c.slug === emProcesso.slug && c.kind === emProcesso.kind;
    const ehManual = (c: { slug: string; kind: string }) =>
      !!prio && c.slug === prio.slug && c.kind === prio.kind;

    const linhas: InlineKeyboardButton[][] = [];
    for (let i = 0; i < fatia.length; i += 2) {
      linhas.push(fatia.slice(i, i + 2).map((c) => ({
        text:
          `${c.kind === 's' ? '📺 Série' : '🎬 Filme'}` +
          `${ehProcesso(c) ? ' ▶️' : ''}${ehManual(c) ? ' ⭐' : ''}` +
          ` · ${rotulo(c.name)} (${c.pendentes}${c.falhados ? ` ⚠️${c.falhados}` : ''})`,
        callback_data: `prio:${c.kind}:${c.slug}`,
      })));
    }
    const nav: InlineKeyboardButton[] = [];
    if (atual > 1) nav.push({ text: '◀️', callback_data: `catf:${kind}:${atual - 1}` });
    nav.push({ text: `${atual}/${paginas}`, callback_data: 'noop' });
    if (atual < paginas) nav.push({ text: '▶️', callback_data: `catf:${kind}:${atual + 1}` });
    linhas.push(nav);
    if (prio) linhas.push([{ text: `❌ Tirar prioridade de ${rotulo(prio.name)}`, callback_data: 'unprio' }]);
    linhas.push([{ text: '⬅️ Escolher tipo', callback_data: 'cats' }]);

    const fontePrioNome = fontePrio ? fontePrio.nome : null;
    const cabec = emProcesso
      ? `📂 *Priorizar ${tipoNome}*\n\n${prio ? '⭐' : '▶️'} Sendo subida agora: *${emProcesso.name}* ${emProcesso.kind === 's' ? '📺' : '🎬'}${progTxt}${fontePrioNome ? `\n⭐ Playlist priorizada: *${fontePrioNome}*` : ''}`
      : `📂 *Priorizar ${tipoNome}*${fontePrioNome ? `\n⭐ Playlist priorizada: *${fontePrioNome}*` : ''}`;
    const rodape = prio
      ? `\nPrioridade manual ativa. Quando ela terminar, o sistema segue sozinho para a categoria com mais pendências.`
      : `\nO sistema sobe uma categoria inteira por vez e depois vai sozinho para a próxima. Toque para furar a fila.`;
    const texto = `${cabec}\n${rodape}\n\n${cats.length} gênero(s) de ${tipoNome} com pendência.`;
    return { texto, teclado: linhas };
  };

  const mostrarPriorizarTipo = async (ctx: Context): Promise<void> => {
    await ctx.answerCallbackQuery();
    const texto = '📂 *Priorizar*\n\nEscolha o tipo:';
    const teclado: InlineKeyboardButton[][] = [
      [{ text: '🎬 Filmes com pendência', callback_data: 'catf:m:1' }],
      [{ text: '📺 Séries com pendência', callback_data: 'catf:s:1' }],
      [{ text: '⬅️ Voltar', callback_data: 'menu' }],
    ];
    const t = ctx.callbackQuery?.message;
    if (t) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
  };

  // Botões antigos (`cats:2`) abrem o seletor em vez de quebrar.
  bot.callbackQuery(/^cats(?::\d+)?$/, async (ctx) => {
    await mostrarPriorizarTipo(ctx);
  });

  bot.callbackQuery(/^catf:(m|s)(?::(\d+))?$/, async (ctx) => {
    const kind = ctx.match[1] as 'm' | 's';
    const pagina = Number(ctx.match?.[2] ?? 1);
    try {
      const { texto, teclado } = await telaCategorias(kind, pagina);
      await ctx.answerCallbackQuery().catch(() => undefined);
      const t = ctx.callbackQuery?.message;
      if (t) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } }).catch(async () => {
        await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } }).catch(() => undefined);
      });
      else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
    } catch (e) {
      await ctx.answerCallbackQuery({ text: 'Erro ao carregar. Tente de novo.' }).catch(() => undefined);
      logger.warn({ err: (e as Error).message, kind, pagina }, 'falha em catf');
    }
  });

  // Aceita o formato novo `prio:<kind>:<slug>` e o antigo `prio:<slug>`
  // (botões já enviados em conversas anteriores continuam funcionando).
  bot.callbackQuery(/^prio:(?:([ms]):)?([\w-]+)$/, async (ctx) => {
    await ctx.answerCallbackQuery('priorizando…').catch(() => undefined);
    const kind = ctx.match[1] as 'm' | 's' | undefined;
    const slug = ctx.match[2];
    const c = await (async () => {
      const r = await (await import('./services/playlists.ts')).listCategoriasComFila();
      return r.find((x: any) => x.slug === slug && (!kind || x.kind === kind));
    })();
    if (!c) {
      await ctx.reply('❌ Categoria não encontrada.');
      return;
    }
    const pend = c.pendentes;
    const ehSerie = c.kind === 's';
    const nome = c.name;
    const texto = `⭐ *Priorizar: ${nome}*\n\n${ehSerie ? 'Categoria de **séries**' : 'Categoria de **filmes**'}.\n*${pend}* títulos disponíveis.\n\nDeseja subir *agora* (fura a fila atual) ou *aguardar* a categoria atual terminar?`;
    const k = kind ?? c.kind;
    const teclado = { inline_keyboard: [
      [{ text: '🚀 Subir agora', callback_data: `prio_now:${k}:${slug}` }],
      [{ text: '⏳ Aguardar categoria atual', callback_data: `prio_later:${k}:${slug}` }],
      [{ text: '⬅️ Cancelar', callback_data: 'cats' }],
    ] };
    const opcoes = { parse_mode: 'Markdown' as const, reply_markup: teclado };
    const editado = ctx.callbackQuery?.message
      ? await ctx.editMessageText(texto, opcoes).then(() => true).catch(() => false)
      : false;
    if (!editado) await ctx.reply(texto, opcoes);
  });

  bot.callbackQuery(/^prio_now:(?:([ms]):)?([\w-]+)$/, async (ctx) => {
    await ctx.answerCallbackQuery('priorizando…').catch(() => undefined);
    const kind = ctx.match[1] as 'm' | 's' | undefined;
    const slug = ctx.match[2];
    const { definirPrioridade } = await import('./services/playlists.ts');
    const escolhida = await definirPrioridade(slug, kind);
    if (!escolhida) { await ctx.reply('❌ Categoria não encontrada.'); return; }
    const pend = await (await import('./services/playlists.ts')).countForPlaylist({ categorySlug: slug, kind });
    const ehSerie = escolhida.kind === 's';
    const texto = ehSerie
      ? `⭐ *Prioridade: ${escolhida.name}*\n\nCategoria de **séries**. Vou subir esta categoria agora.\n\n*${pend}* títulos disponíveis.`
      : `⭐ *Prioridade: ${escolhida.name}*\n\nCategoria de **filmes**. Os próximos vídeos a subir serão deste gênero.\n\n*${pend}* títulos já disponíveis.`;
    const teclado = { inline_keyboard: [[{ text: '📂 Categorias', callback_data: 'cats' }], [{ text: '⬅️ Voltar', callback_data: 'menu' }]] };
    const opcoes = { parse_mode: 'Markdown' as const, reply_markup: teclado };
    const editado = ctx.callbackQuery?.message
      ? await ctx.editMessageText(texto, opcoes).then(() => true).catch(() => false)
      : false;
    if (!editado) await ctx.reply(texto, opcoes);
    logger.info({ categoria: slug, disponiveis: pend, serie: ehSerie }, 'prioridade de categoria definida pelo bot (agora)');
  });

  bot.callbackQuery(/^prio_later:(?:([ms]):)?([\w-]+)$/, async (ctx) => {
    await ctx.answerCallbackQuery('agendando…').catch(() => undefined);
    const kind = (ctx.match[1] as 'm' | 's' | undefined) ?? 'm';
    const slug = ctx.match[2];
    const { listCategoriasComFila } = await import('./services/playlists.ts');
    const cats = await listCategoriasComFila();
    const c = cats.find((x: any) => x.slug === slug && x.kind === kind);
    if (!c) { await ctx.reply('❌ Categoria não encontrada.'); return; }
    const r = getRedis();
    await r.set('vod:pending_priority', JSON.stringify({ slug, kind, name: c.name }));
    const texto = `⏳ *Prioridade agendada: ${c.name}*\n\nSerá subida assim que a categoria atual terminar. Nenhum vídeo foi interrompido.`;
    const teclado = { inline_keyboard: [[{ text: '📂 Categorias', callback_data: 'cats' }], [{ text: '⬅️ Voltar', callback_data: 'menu' }]] };
    const opcoes = { parse_mode: 'Markdown' as const, reply_markup: teclado };
    const editado = ctx.callbackQuery?.message
      ? await ctx.editMessageText(texto, opcoes).then(() => true).catch(() => false)
      : false;
    if (!editado) await ctx.reply(texto, opcoes);
    logger.info({ categoria: slug, kind }, 'prioridade de categoria agendada');
  });

  bot.callbackQuery('unprio', async (ctx) => {
    await limparPrioridade();
    await ctx.answerCallbackQuery();
    const texto = '✅ Prioridade removida. O sistema volta a escolher sozinho a categoria com mais pendências.';
    const t = ctx.callbackQuery?.message;
    if (t) await ctx.editMessageText(texto, { reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: 'menu' }]] } });
    else await ctx.reply(texto, { reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: 'menu' }]] } });
    logger.info('prioridade removida pelo bot');
  });

  // ---------- reprocessar categorias concluídas ----------
  const REPROC_POR_PAGINA = 10;

  const mostrarReprocessoTipo = async (ctx: Context): Promise<void> => {
    const texto =
      '♻️ *Reprocessar categorias*\n\nEscolha o tipo:\n\n' +
      '• Reenvia vídeos que falharam e nunca chegaram ao Telegram.\n' +
      '• Reimporta as playlists ativas para incluir temporadas/episódios novos.\n' +
      '• Não apaga nada nem reenvia o que já está no ar.';
    const teclado: InlineKeyboardButton[][] = [
      [{ text: '🎬 Filmes concluídos', callback_data: 'reproc:m:1' }],
      [{ text: '📺 Séries concluídas', callback_data: 'reproc:s:1' }],
      [{ text: '⬅️ Voltar', callback_data: 'menu' }],
    ];
    const t = ctx.callbackQuery?.message;
    if (t) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
  };

  bot.callbackQuery('reproc', async (ctx) => {
    await mostrarReprocessoTipo(ctx);
  });

  bot.callbackQuery(/^reproc:(m|s)(?::(\d+))?$/, async (ctx) => {
    const kind = ctx.match[1] as 'm' | 's';
    const pagina = Number(ctx.match?.[2] ?? 1);
    const cats = await listarCategoriasParaReprocesso(kind);
    if (!cats.length) {
      const texto = `✅ Não há categorias de ${kind === 's' ? 'séries' : 'filmes'} para reprocessar.`;
      const t = ctx.callbackQuery?.message;
      if (t) await ctx.editMessageText(texto, { reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: 'reproc' }]] } });
      else await ctx.reply(texto);
      return;
    }
    const paginas = Math.max(1, Math.ceil(cats.length / REPROC_POR_PAGINA));
    const atual = Math.min(Math.max(1, pagina), paginas);
    const fatia = cats.slice((atual - 1) * REPROC_POR_PAGINA, atual * REPROC_POR_PAGINA);
    const linhas: InlineKeyboardButton[][] = fatia.map((c) => [{
      text: `${kind === 's' ? '📺' : '🎬'} ${rotulo(c.name)} — ⚠️${c.falhados} falhos · ✅${c.concluidos} no ar`,
      callback_data: `reproc_cat:${c.category_id}`,
    }]);
    const nav: InlineKeyboardButton[] = [];
    if (atual > 1) nav.push({ text: '◀️', callback_data: `reproc:${kind}:${atual - 1}` });
    nav.push({ text: `${atual}/${paginas}`, callback_data: 'noop' });
    if (atual < paginas) nav.push({ text: '▶️', callback_data: `reproc:${kind}:${atual + 1}` });
    linhas.push(nav);
    linhas.push([{ text: '⬅️ Escolher tipo', callback_data: 'reproc' }]);
    const texto = `♻️ *Categorias de ${kind === 's' ? 'séries' : 'filmes'} concluídas*\n\n${cats.length} categoria(s) com falhas ou sem pendência ativa.`;
    const t = ctx.callbackQuery?.message;
    if (t) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: linhas } });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: linhas } });
  });

  bot.callbackQuery(/^reproc_cat:(\d+)$/, async (ctx) => {
    const det = await detalhesCategoriaParaReprocesso(Number(ctx.match[1]));
    if (!det) {
      await ctx.reply('❌ Categoria não encontrada.');
      return;
    }
    const fontesTxt = det.fontes.length
      ? det.fontes.map((f) =>
          `• ${escMd(rotulo(f.nome))} — ${f.disponivel ? (f.tipo === 'local' ? 'arquivo local' : 'remota') : '❌ indisponível'}`,
        ).join('\n')
      : '• nenhuma playlist ativa vinculada';
    const texto =
      `♻️ *Reprocessar: ${escMd(rotulo(det.name))}* ${det.kind === 's' ? '📺' : '🎬'}\n\n` +
      `✅ no ar: *${det.concluidos}*\n⚠️ FAILED: *${det.falhados}*\n⏳ PENDING: *${det.pendentes}*\n\n` +
      `*Playlists ativas:*\n${fontesTxt}\n\n` +
      'Vai reimportar o que estiver disponível (novas temporadas entram na fila) e devolver os FAILED sem parte enviada. Nada é apagado.';
    const teclado: InlineKeyboardButton[][] = [
      [{ text: '🚀 Reprocessar agora', callback_data: `reproc_run:${det.category_id}` }],
      [{ text: '⬅️ Voltar', callback_data: `reproc:${det.kind}:1` }],
    ];
    const t = ctx.callbackQuery?.message;
    if (t) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
  });

  bot.callbackQuery(/^reproc_run:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery('iniciando…').catch(() => undefined);
    const categoryId = Number(ctx.match[1]);
    const { spawn } = await import('node:child_process');
    const child = spawn(
      '/usr/bin/node',
      ['--experimental-strip-types', 'scripts/reprocessar-categoria.mts', String(categoryId)],
      {
        cwd: '/root/vod',
        env: { ...process.env, ADMIN_TG_ID: String(config.adminTgId) },
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    await ctx.reply(
      '♻️ *Reprocesso iniciado em segundo plano.*\n\n' +
      'As playlists disponíveis serão reimportadas, os FAILED voltam para a fila e eu aviso aqui quando terminar.',
      { parse_mode: 'Markdown' },
    );
    logger.info({ categoriaId: categoryId }, 'reprocesso de categoria iniciado pelo bot');
  });

  // ---------- callback: menu principal ----------
  bot.callbackQuery(/^menu$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(MENU_TEXTO, {
      parse_mode: 'Markdown',
      reply_markup: menuTeclado(),
    });
  });

  bot.command('help', (ctx) => ctx.reply(
    'Comandos:\n/start — menu principal\n/filmes — filmes por gênero\n/series — séries\n/buscar <texto> — busca por título\n/subir <texto> — subir título específico\n/m3u — playlists\n/fontes — playlists importadas (priorizar/desativar)\n\nDica: em qualquer tela use ◀️ ▶️ para passar as páginas e ⬅️ Voltar para voltar.',
  ));

  // Subir um título específico (independente da categoria)
  bot.command('subir', async (ctx) => {
    const termo = (ctx.match ?? '').trim();
    if (!termo) {
      await ctx.reply('Uso: /subir <título>');
      return;
    }
    const r = await q<{ id: number; title: string }>(
      `SELECT id, title FROM videos WHERE title ILIKE $1 AND status = 'PENDING' ORDER BY id LIMIT 10`,
      [`%${termo}%`],
    );
    if (!r.rows.length) {
      await ctx.reply('❌ Nenhum título pendente encontrado.');
      return;
    }
    const kb = new InlineKeyboard();
    for (const v of r.rows) kb.text(rotulo(v.title), `subirvid:${v.id}`).row();
    kb.row().text('⬅️ Voltar', 'menu');
    await ctx.reply('Escolha o título para subir agora:', { reply_markup: kb });
  });

  bot.callbackQuery(/^subirvid:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery('enfileirando…').catch(() => undefined);
    const id = Number(ctx.match[1]);
    try {
      const { enqueue } = await import('./queue/queues.ts');
      await enqueue('DOWNLOAD', { videoId: id }, 1);
      await ctx.reply(`✅ Título #${id} enfileirado para subir.`);
    } catch (e) {
      await ctx.reply(`❌ Falha ao enfileirar: ${(e as Error).message}`);
    }
  });

  // ---------- backup ----------
  // Guarda o que é insubstituível: o banco (com file_id de cada parte no
  // Telegram, que é o que faz o link fixo tocar) + .env (tokens, domínio) +
  // código. Os bytes dos vídeos não vão: já estão no Telegram.
  const soAdmin = async (ctx: any): Promise<boolean> => {
    if (ctx.from?.id === config.adminTgId) return true;
    await ctx.answerCallbackQuery('só o administrador').catch(() => undefined);
    return false;
  };

  // Manda o .tar.gz para o chat de quem clicou, via Local Bot API (multipart
  // no loopback, até 2000 MB — o caminho file:// ficaria 404 depois).
  const enviarBackupParaChat = async (chatId: number, arquivo: string): Promise<void> => {
    if (!/^vod-[\w-]+\.tar\.gz$/.test(arquivo)) throw new Error('nome de backup inválido');
    await sendDocumentLocal(chatId, join(BACKUP_DIR, arquivo), arquivo, undefined, {
      mime: 'application/gzip',
      sempreMultipart: true,
    });
  };

  const TELA_BACKUP = '💾 *Backup*\n\nO backup guarda o **catálogo completo** (filmes e séries) e a **referência de cada parte no Telegram** — é isso que faz os links fixos tocarem. Os bytes dos vídeos não são copiados porque já estão no Telegram.\n\nO que você quer?';

  bot.callbackQuery(/^bk$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(TELA_BACKUP, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '📦 Gerar backup agora', callback_data: 'bkg:1' }],
          [{ text: '🗂 Ver backups e o que tem dentro', callback_data: 'bkl' }],
          [{ text: '📋 O que fazer ao restaurar', callback_data: 'bkr' }],
          [{ text: '⬅️ Voltar', callback_data: 'menu' }],
        ],
      },
    });
  });

  bot.callbackQuery(/^bkg:(\d+)$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    await ctx.answerCallbackQuery('gerando…');
    try {
      const info = await gerarBackup();
      await ctx.reply(
        `✅ *Backup criado*\n\nArquivo: \`${info.arquivo}\`\nTamanho: ${info.tamanhoHumano}\n\n📤 *Enviando o arquivo para este chat…*\n\n*O que tem dentro:*\n${info.conteudo
          .map((c) => `• \`${c.nome}\` — ${c.descricao} (${humano(c.bytes)})`)
          .join('\n')}\n\n*Estado salvo:*\n• ${info.estatisticas.videos} vídeos no catálogo (${info.estatisticas.concluidos} no ar)\n• ${info.estatisticas.series} de séries\n• ${info.estatisticas.partesTelegram} partes indexadas no Telegram\n• ${info.estatisticas.categorias} categorias\n\nO passo a passo de restauração está em \`MANIFESTO.txt\` dentro do arquivo, e também no botão "O que fazer ao restaurar".`,
        { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '📤 Reenviar arquivo', callback_data: `bks:${info.arquivo}` }], [{ text: '⬅️ Voltar', callback_data: 'bk' }]] } },
      );
      try {
        if (!ctx.chat) throw new Error('chat do callback indisponível');
        await enviarBackupParaChat(ctx.chat.id, info.arquivo);
      } catch (e) {
        await ctx.reply(`⚠️ Backup criado, mas falhou ao enviar o arquivo: ${(e as Error).message.slice(0, 200)}`);
      }
    } catch (e) {
      await ctx.reply(`❌ Falha ao gerar backup: ${(e as Error).message.slice(0, 300)}`);
    }
  });

  bot.callbackQuery(/^bkl$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    await ctx.answerCallbackQuery();
    const lista = await listarBackups();
    if (!lista.length) {
      await ctx.editMessageText('📂 *Backups*\n\nNenhum backup gerado ainda.', {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: 'bk' }]] },
      });
      return;
    }
    const linhas = lista.slice(0, 8).map((b) => [
      {
        text: `📦 ${b.arquivo.replace(/^vod-|\.tar\.gz$/g, '')} · ${b.tamanhoHumano}`,
        callback_data: `bkd:${b.arquivo.length}:${b.arquivo}`,
      },
    ]);
    linhas.push([{ text: '⬅️ Voltar', callback_data: 'bk' }]);
    const texto = lista
      .slice(0, 8)
      .map((b) => `• \`${b.arquivo}\`\n  ${b.tamanhoHumano} — ${b.criadoEm.slice(0, 19).replace('T', ' ')}\n  ${b.estatisticas.videos} vídeos, ${b.estatisticas.partesTelegram} partes`)
      .join('\n');
    await ctx.editMessageText(`🗂 *Backups disponíveis*\n\n${texto}`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: linhas },
    });
  });

  bot.callbackQuery(/^bkd:/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const dados = (ctx.match as RegExpMatchArray)[0].replace('bkd:', '');
    const dois = dados.indexOf(':');
    const arquivo = dados.slice(dois + 1);
    const lista = await listarBackups();
    const b = lista.find((x) => x.arquivo === arquivo);
    await ctx.answerCallbackQuery();
    if (!b) {
      await ctx.reply('❌ Backup não encontrado.');
      return;
    }
    await ctx.reply(
      `📦 *${b.arquivo}*\nCriado: ${b.criadoEm.slice(0, 19).replace('T', ' ')} — ${b.tamanhoHumano}\n\n*Conteúdo:*\n${b.conteudo
        .map((c) => `• \`${c.nome}\` — ${c.descricao} (${humano(c.bytes)})`)
        .join('\n')}\n\n*Estado do catálogo neste backup:*\n• ${b.estatisticas.videos} vídeos (${b.estatisticas.concluidos} no ar)\n• ${b.estatisticas.series} séries\n• ${b.estatisticas.partesTelegram} partes no Telegram\n• ${b.estatisticas.categorias} categorias`,
      { parse_mode: 'Markdown', reply_markup: { inline_keyboard: [[{ text: '📥 Enviar para este chat', callback_data: `bks:${b.arquivo}` }], [{ text: '⬅️ Voltar', callback_data: 'bkl' }]] } },
    );
  });

  bot.callbackQuery(/^bks:/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const arquivo = (ctx.match as RegExpMatchArray)[0].slice('bks:'.length);
    await ctx.answerCallbackQuery('enviando…');
    try {
      if (!ctx.chat) throw new Error('chat do callback indisponível');
      await enviarBackupParaChat(ctx.chat.id, arquivo);
      await ctx.reply(`📤 \`${arquivo}\` enviado para este chat.`, { parse_mode: 'Markdown' });
    } catch (e) {
      await ctx.reply(`❌ Falha ao enviar \`${arquivo}\`: ${(e as Error).message.slice(0, 200)}`, { parse_mode: 'Markdown' });
    }
  });

  bot.callbackQuery(/^bkr$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(TEXTO_RESTAURACAO, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: 'bk' }]] },
    });
  });

  bot.command('backup', async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    await ctx.reply('💾 *Backup*\n\nUse os botões abaixo.', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [[{ text: '📦 Gerar agora', callback_data: 'bkg:1' }], [{ text: '🗂 Ver backups', callback_data: 'bkl' }], [{ text: '⬅️ Menu', callback_data: 'menu' }]] },
    });
  });

  // ---------- TMDB: chave da API + recategorização ----------
  // A chave fica no app_settings e não no .env de propósito: o operador troca
  // pelo Telegram, sem acessar a VPS, e o valor vale na hora para quem importa.
  bot.command('tmdb', async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const arg = ((ctx as any).message?.text ?? '').split(/\s+/).slice(1).join(' ').trim();
    const { chaveTmdb, chaveFonte, chaveMascarada } = await import('./services/tmdb.ts');
    const { setSetting, delSetting } = await import('./services/settings.ts');

    if (!arg) {
      const chave = await chaveTmdb();
      const fonte = await chaveFonte();
      await ctx.reply(
        `🎬 *TMDB — gênero dos filmes e séries*\n\n` +
        `Chave: \`${chaveMascarada(chave)}\`\n` +
        `Origem: ${fonte === 'bot' ? 'definida pelo bot' : fonte === 'env' ? 'definida no .env' : '—'}\n\n` +
        `Com a chave ativa, cada filme recebe o gênero oficial da TMDB (pode ter vários) ` +
        `em vez do rótulo da playlist de origem.\n\n` +
        `*Como usar:*\n` +
        `/tmdb <chave> — definir nova chave\n` +
        `/tmdb limpar — remover a definida pelo bot\n` +
        `/categorizar — reclassificar todo o acervo já enviado\n` +
        `/tmdb — ver esta tela`,
        { parse_mode: 'Markdown' },
      );
      return;
    }

    if (['limpar', 'off', 'remover', 'clear'].includes(arg.toLowerCase())) {
      await delSetting('tmdb_api_key');
      await ctx.reply('🗑️ Chave TMDB do bot removida. O .env (se houver) passa a valer.');
      return;
    }

    if (!/^[0-9a-f]{32}$/i.test(arg)) {
      await ctx.reply('❌ Formato inválido. A chave v3 da TMDB tem 32 caracteres hexadecimais.\n\nMe envie `/tmdb 0123456789abcdef0123456789abcdef`');
      return;
    }

    await setSetting('tmdb_api_key', arg);
    const { generosTmdb } = await import('./services/tmdb.ts');
    const teste = await generosTmdb('The Shawshank Redemption (1994)');
    const ok = teste.casou && teste.slugs.length > 0;
    await ctx.reply(
      `${ok ? '✅' : '⚠️'} Chave TMDB salva em \`app_settings\`.\n\n` +
      `Teste: *The Shawshank Redemption (1994)* → ${teste.slugs.join(', ') || '(sem gênero)'}\n` +
      `Casamento: ${ok ? 'ok' : 'não confirmado — verifique a chave'}\n\n` +
      `Rode \`/categorizar\` para aplicar ao acervo já enviado.`,
      { parse_mode: 'Markdown' },
    );
  });

  // Reclassifica o acervo em um processo separado, para não travar o bot.
  // O próprio script avisa no Telegram quando termina.
  bot.command('categorizar', async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const { spawn } = await import('node:child_process');
    const child = spawn(
      '/usr/bin/node',
      ['--experimental-strip-types', 'scripts/reclassificar-tmdb.mts', '--aplicar', '--notificar'],
      { cwd: '/root/vod', env: { ...process.env, ADMIN_TG_ID: String(config.adminTgId) }, detached: true, stdio: 'ignore' },
    );
    child.unref();
    await ctx.reply(
      '🎬 *Recategorizando o acervo com a TMDB*\n\n' +
      'Processo rodando em segundo plano (filmes + séries já enviados).\n' +
      'Aviso aqui quando terminar — o que não casar com segurança fica de fora e vai para revisão.',
      { parse_mode: 'Markdown' },
    );
  });


  // ---------- callback: categorias (por tipo) ----------
  bot.callbackQuery(/^cat:(m|s)$/, async (ctx) => {
    const kind = ctx.match[1] as 'm' | 's';
    if (kind === 'm') {
      const cats = await listCategories(kind);
      const kb = cats.map((c) => [{ text: `${c.name} (${c.total})`, callback_data: `list:${kind}:${c.slug}` }]);
      await ctx.answerCallbackQuery();
      await ctx.editMessageText('🎬 *Filmes por gênero*', {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: comVoltar(kb) },
      });
      return;
    }
    // séries: listar categorias de série com contagem de SÉRIES
    const cats = await listCategories(kind);
    const kb = cats.map((c) => [{ text: `${c.name} (${c.total})`, callback_data: `lst:s:${c.slug}` }]);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText('📺 *Séries por categoria*', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: comVoltar(kb) },
    });
  });

  // ---------- listar vídeos de uma categoria ----------
  // Mensagens antigas ainda têm botões `list:`; isso abre a primeira página.
  // Numa categoria de SÉRIE o caminho passa pela temporada antes dos episódios:
  // sem isso os 18 episódios de 3 temporadas sairiam planos misturados.
  bot.callbackQuery(/^list:(m|s):([\w-]+)$/, async (ctx) => {
    const kind = ctx.match[1] as 'm' | 's';
    const slug = ctx.match[2];

    if (kind === 's') {
      const temporadas = await listSeasons(slug);
      if (temporadas.length) {
        await ctx.answerCallbackQuery();
        const kb = temporadas.map((t) => [{
          text: `📁 Temporada ${t.number} (${t.ok}/${t.eps})`,
          callback_data: `temp:${slug}:${t.number}`,
        }]);
        await ctx.editMessageText(`📺 *${await nomeDaCategoria(kind, slug)}*\n\nEscolha a temporada:`, {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: comVoltar(kb) },
        });
        return;
      }
      // Categoria de série sem vínculo de temporada (importação antiga):
      // cai na lista plana de antes em vez de ficar vazia.
    }

    const total = await countForPlaylist({ kind, categorySlug: slug });
    if (!total) {
      await ctx.answerCallbackQuery({ text: 'Categoria vazia' });
      return;
    }
    const entradas = await listForPlaylist({ kind, categorySlug: slug, limit: POR_PAGINA });
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `${await nomeDaCategoria(kind, slug)}\n\n${lista(entradas)}\n\nPágina 1/${paginaDe(total)} — ${total} títulos`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            ...botoesItens(entradas),
            ...linhaNavegar('page', `${kind}:${slug}`, 1, paginaDe(total)),
            [{ text: '⬅️ Voltar', callback_data: `cat:${kind}` }],
          ],
        },
      },
    );
  });

  /** Tela de episódios de uma temporada — usada por `temp:` e pela paginação `pags:`. */
  const telaTemporada = async (slug: string, temporada: number, pagina: number) => {
    const filtro = { kind: 's' as const, categorySlug: slug, seasonNumber: temporada };
    const total = await countForPlaylist(filtro);
    const totalPaginas = paginaDe(total);
    const p = Math.min(Math.max(1, pagina), totalPaginas);
    const entradas = await listForPlaylist({ ...filtro, limit: POR_PAGINA, offset: (p - 1) * POR_PAGINA });
    const nome = await nomeDaCategoria('s', slug);
    return {
      texto: `📺 *${nome}* — Temporada ${temporada}\n\n${lista(entradas)}\n\nPágina ${p}/${totalPaginas} — ${total} episódios`,
      teclado: [
        ...botoesItens(entradas),
        ...linhaNavegar('pags', `${slug}:${temporada}`, p, totalPaginas),
        [{ text: '⬅️ Temporadas', callback_data: `list:s:${slug}` }],
      ] as InlineKeyboardButton[][],
    };
  };

  // ---------- episódios de uma temporada ----------
  bot.callbackQuery(/^temp:([\w-]+):(\d+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const temporada = Number(ctx.match[2]);
    const { texto, teclado } = await telaTemporada(slug, temporada, 1);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
  });

  // ---------- página dentro de uma temporada ----------
  bot.callbackQuery(/^pags:([\w-]+):(\d+):(\d+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const temporada = Number(ctx.match[2]);
    const { texto, teclado } = await telaTemporada(slug, temporada, Number(ctx.match[3]));
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
  });

  // ---------- importar vídeo encaminhado ----------
  /** Aceita vídeo que o usuário encaminhou para o bot.
   *  O título vem do texto da mensagem (o usuário escreve o nome e a sinopse
   *  junto do vídeo); se não houver, caímos no nome do arquivo. */
  const registrarEncaminhado = async (
    ctx: Context,
    fileId: string,
    caption: string,
    tamanho: number,
    fileName: string,
  ) => {
    const primeiraLinha = caption.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
    const bruto = primeiraLinha || fileName.replace(/\.[a-z0-9]+$/i, '');
    const mb = tamanho ? (tamanho / 1048576).toFixed(0) : '?';
    await ctx.replyWithChatAction('typing').catch(() => undefined);

    const id = normalizeTitleForIdentity(bruto);
    const titulo = tituloLimpo(id.title);
    const ano = id.year;
    if (!id.titleNormalized) {
      await ctx.reply('❌ Não consegui identificar o título. Responda com o nome do filme.');
      return;
    }

    const dup = await q<VideoRow>(
      `SELECT * FROM videos WHERE content_key = $1 LIMIT 1`,
      [contentKeyHash(dedupKeyOf({ ...id, isSeries: false, kind: 'm' }))],
    );
    const existente = dup.rows[0];
    if (existente && existente.status === 'COMPLETED') {
      await ctx.reply(`✅ *${titulo}* já está no VOD Storage.\n${vlcLink(existente.slug)}`, { parse_mode: 'Markdown' });
      return;
    }

    // Hash pelo file_id: dois forwards do mesmo arquivo caem no mesmo vídeo.
    const { video, isNew } = await upsertVideo(
      { ...id, isSeries: false, kind: 'm' },
      { sourceUrl: `tgfile:${fileId}`, sourceHash: `tgfile:${fileId}` },
    );
    await enqueue('DOWNLOAD', { videoId: video.id });
    await trackJob('DOWNLOAD', video.id);

    // O título já existia no catálogo: o dedup devolveu o vídeo antigo, com a
    // fonte antiga (link de provedor que pode estar morto). O arquivo que o
    // usuário acabou de enviar vale mais que esse link, então troca a fonte.
    if (!isNew && !video.source_url?.startsWith('tgfile:')) {
      await q(
        `UPDATE videos SET source_url = $1, source_hash = $2, updated_at = now() WHERE id = $3`,
        [`tgfile:${fileId}`, `tgfile:${fileId}`, video.id],
      );
      logger.info({ videoId: video.id, titulo }, 'fonte trocada pelo arquivo encaminhado');
    }
    logger.info({ videoId: video.id, titulo, mb }, 'vídeo encaminhado registrado');

    // [28/10/2026] Vídeos encaminhados pelo Telegram ficavam SEM categoria:
    // ao serem enviados não apareciam em nenhuma lista do bot (auditoria achou
    // 38 séries e ~90 filmes COMPLETED sem vínculo, ex.: Red Balloon,
    // Descendants of the Sun). Agora recebem categoria pela mesma heurística
    // do importador (gênero canônico ou "outros"/"importados").
    await assignCategories(
      video.id,
      video.is_series ? 's' : 'm',
      '',
      `${titulo}${ano ? ` ${ano}` : ''}`,
    );

    await ctx.reply(
      isNew
        ? `📥 *${titulo}*${ano ? ` (${ano})` : ''} — ${mb} MB\nNa fila para o VOD Storage.`
        : `♻️ *${titulo}* já estava na fila.`,
      { parse_mode: 'Markdown' },
    );
  };

  // ---------- importar M3U por documento ou URL ----------
  const importar = async (ctx: Context, content: string, nome: string) => {
    await ctx.reply('⬇️ Importação iniciada. Pode continuar usando o bot; acompanhe em 🗂 Fontes.');
    void importM3U(nome, { name: nome, content })
      .then(async (r) => {
        const kb: InlineKeyboardButton[][] = [
          [{ text: '🗂 Abrir esta playlist', callback_data: `fonte:${r.sourceId}` }],
        ];
        await ctx
          .reply(textoM3U(r), { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } })
          .catch(() => undefined);
      })
      .catch(async (e) => {
        logger.error({ err: (e as Error).message, nome }, 'falha ao importar m3u via bot');
        await ctx.reply(`❌ Erro ao importar playlist: ${(e as Error).message}`).catch(() => undefined);
      });
  };

  const importarUrl = async (ctx: Context, link: string) => {
    await ctx.reply('⬇️ Importação iniciada. Pode continuar usando o bot; acompanhe em 🗂 Fontes.');
    void importM3U(link, { name: link })
      .then(async (r) => {
        const kb: InlineKeyboardButton[][] = [
          [{ text: '🗂 Abrir esta playlist', callback_data: `fonte:${r.sourceId}` }],
        ];
        await ctx
          .reply(textoM3U(r), { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } })
          .catch(() => undefined);
      })
      .catch(async (e) => {
        logger.error({ err: (e as Error).message, link }, 'falha ao importar m3u via link');
        await ctx.reply(`❌ Erro ao importar playlist: ${(e as Error).message}`).catch(() => undefined);
      });
  };

  bot.on('message:document', async (ctx) => {
    const doc = ctx.message.document;
    if (!doc) return;
    const fn = (doc.file_name ?? '').toLowerCase();
    const mime = (doc.mime_type ?? '').toLowerCase();
    // Playlist enviada como ARQUIVO: .m3u, .m3u8 ou .txt — mesmo fluxo do link.
    // O Telegram manda .m3u8 muitas vezes como application/octet-stream (sem
    // extensão confiável), então o MIME também conta.
    const ehPlaylist =
      /\.(m3u8?|txt)$/i.test(fn) ||
      /mpegurl|m3u8?|vnd\.apple\.mpegurl/i.test(mime);
    if (!ehPlaylist) {
      // Vídeo encaminhado pelo usuário: entra na fila para ir ao VOD Storage.
      await registrarEncaminhado(ctx, doc.file_id, ctx.message.caption ?? '', doc.file_size ?? 0, doc.file_name ?? '');
      return;
    }
    await ctx.replyWithChatAction('typing').catch(() => undefined);
    try {
      const f = await getFile(doc.file_id);
      const content = await readFile(f.path, 'utf8');
      // Sem nome, usa um identificador único: senão duas playlists anônimas
      // diferentes caem na mesma `file://local:m3u` e se misturam.
      const nome = doc.file_name ?? `playlist-${doc.file_unique_id || Date.now()}.m3u`;
      await importar(ctx, content, nome);
    } catch (e) {
      await ctx.reply(`❌ Erro ao baixar documento: ${(e as Error).message}`);
    }
  });

  bot.command('coletar', async (ctx) => {
    const text = (ctx.match ?? '').trim();
    if (!text) return ctx.reply('Uso: /coletar <url_m3u>');
    if (!/^https?:/i.test(text)) return ctx.reply('URL inválida. Envie http(s)://...');
    await importarUrl(ctx, text);
  });

  // ---------- import de canal do Telegram (link t.me) ----------
  /** Estado por conversa entre analisar e importar (o bot pergunta tipo e categoria). */
  const pendentes = new Map<number, {
    link: string; titulo: string; total: number; kind?: 'm' | 's'; esperandoNome?: boolean; esperandoBusca?: boolean;
    /** [28/10/2026] Tudo que a análise prévia leu (para segmentar com IA sem reler). */
    brutos?: { ref: string; bruto: string; arquivo: string; descricao: string }[];
    /** Séries segmentadas pela IA: título + episódios por temporada. */
    seriesIA?: SerieIA[];
    /** ref -> série (IA), para o import não refazer a segmentação. */
    mapaIA?: Map<string, { serie: string; temporada: number; episodio: number; idioma?: 'dub' | 'leg' }>;
  }>();

  /** Responde o callback sem nunca derrubar o fluxo (a query pode já ter expirado). */
  const safeAnswer = async (ctx: Context, text?: string): Promise<void> => {
    try { await ctx.answerCallbackQuery(text ? { text } : undefined); } catch { /* já respondida/expirada */ }
  };

  /** Pausa a lista que estava rodando e a retoma no fim, para o import não embaralhar a ordem. */
  const comListaAnteriorPausada = async <T>(fn: () => Promise<T>): Promise<T> => {
    const catAntes = await lerCategoriaAtual();
    const serieAntes = await lerSerieAtual();
    try {
      return await fn();
    } finally {
      if (catAntes) await gravarCategoriaAtual(catAntes).catch(() => undefined);
      if (serieAntes) await gravarSerieAtual(serieAntes).catch(() => undefined);
    }
  };

  const resumoTexto = (r: ResumoCanal): string => {
    const cats = r.categorias.length
      ? r.categorias
          .map((c) => {
            const n = r.contagem[c] ?? 0;
            return n > 0 ? `• ${c} — *${n}*` : `• ${c}`;
          })
          .join('\n')
      : '—';
    let t =
      `✅ Canal *${r.titulo}* importado.\n\n` +
      `📥 Vídeos novos: *${r.novos}*\n` +
      `🔁 já existentes: *${r.duplicados}*\n` +
      `⏭️ ignorados: *${r.pulados}*\n`;
    if (r.retomados) t += `♻️ recuperados (estavam presos): *${r.retomados}*\n`;
    if (r.semEpisodio) t += `🧩 sem SxxExx (série): *${r.semEpisodio}*\n`;
    if (r.iaDuplicados.length) {
      const amostra = r.iaDuplicados.slice(0, 8).map((d) => `• ${d.titulo} ≈ ${d.existente}`).join('\n');
      const resto = r.iaDuplicados.length > 8 ? `\n_…e mais ${r.iaDuplicados.length - 8}_` : '';
      t += `\n🤖 A IA reconheceu como já existentes (não duplicados): *${r.iaDuplicados.length}*\n${amostra}${resto}\n`;
    }
    t += `\n🏷️ Categorias (item → quantos foram):\n${cats}\n\nDepois de terminar, a lista anterior continua normalmente.`;
    return t;
  };

  /**
   * Prioriza a categoria que acabou de receber os vídeos do import.
   *
   * Sem isto o canal recém-importado cai no FIM da fila: o alimentador sobe UMA
   * categoria por vez e escolhe a de MAIOR pendência — um canal novo com 80
   * títulos ficaria atrás de "Netflix" (25 mil) para sempre, e o usuário veria a
   * categoria dele praticamente vazia (só o que já concluiu). O bot já tem a
   * prioridade manual; aqui ela é aplicada SOZINHA no fim do import e o próprio
   * alimentador a solta quando a categoria termina.
   */
  const priorizarCategoriaImportada = async (
    r: ResumoCanal,
    categoria: CategoriaCanal,
    kind: 'm' | 's',
  ): Promise<string | null> => {
    try {
      let slug: string | null = null;
      if (categoria.modo === 'existente') slug = categoria.slug;
      else if (categoria.modo === 'nova') slug = slugSimples(categoria.nome);
      else {
        // TMDB: a categoria real é a que recebeu MAIS vídeos neste import.
        const top = Object.entries(r.contagem).sort((a, b) => b[1] - a[1])[0]?.[0];
        if (top) {
          const c = await q<{ slug: string }>(
            `SELECT slug FROM categories WHERE kind = $1 AND lower(name) = lower($2) ORDER BY id LIMIT 1`,
            [kind, top],
          );
          slug = c.rows[0]?.slug ?? null;
        }
      }
      if (!slug) return null;
      const ok = await definirPrioridade(slug, kind);
      if (ok) logger.info({ slug, kind }, 'prioridade automática do import definida');
      return ok?.name ?? null;
    } catch (e) {
      logger.warn({ err: (e as Error).message, categoria }, 'não priorizei a categoria do import');
      return null;
    }
  };

  /** Roda o import de fato com a categoria escolhida. */
  const executarImportCanal = async (ctx: Context, chatId: number, categoria: CategoriaCanal) => {
    const p = pendentes.get(chatId);
    if (!p?.kind) {
      await safeAnswer(ctx, 'Importação expirada. Envie o link de novo.');
      return;
    }
    pendentes.delete(chatId);
    await safeAnswer(ctx);
    // reply (mensagem nova) em vez de editMessageText: assim funciona tanto no
    // contexto de callback quanto no de mensagem (que editaria a mensagem errada).
    await ctx.reply('⬇️ Importando o canal... isso pode levar alguns minutos.').catch(() => undefined);
    logger.info({ chatId, link: p.link, kind: p.kind, categoria }, 'import de canal iniciado');
    try {
      const r = await comListaAnteriorPausada(() => importarCanalTelegram(p.link, {
        kind: p.kind!,
        categoria,
        // [28/10/2026] Segmentação IA feita antes da escolha (qual série/
        // temporada/episódio é cada vídeo do canal).
        mapaIA: p.mapaIA,
      }));
      logger.info({ ...r }, 'import de canal concluído');
      // NÃO prioriza automaticamente: o upload dos vídeos já em andamento
      // continua normalmente. O usuário pode priorizar manualmente se quiser.
      let texto = resumoTexto(r);
      texto += `\n\nℹ️ *Os vídeos já em upload continuam normalmente.* Para priorizar esta categoria, use /prioridade.`;
      await ctx.reply(texto, { parse_mode: 'Markdown' }).catch(() => ctx.reply(texto).catch(() => undefined));
    } catch (e) {
      logger.error({ err: (e as Error).message, stack: (e as Error).stack, link: p.link }, 'falha ao importar canal do telegram');
      await ctx.reply(`❌ Erro ao importar: ${(e as Error).message}`);
    }
  };

  /** Analisa o canal (sem gravar) e pergunta FILME ou SÉRIE. */
  const iniciarImportCanal = async (ctx: Context, link: string) => {
    const chatId = ctx.chat?.id ?? 0;
    await ctx.reply('⬇️ Lendo o canal no Telegram... isso pode levar um minuto.');
    let ana;
    try {
      ana = await analisarCanalTelegram(link);
    } catch (e) {
      logger.error({ err: (e as Error).message, link }, 'falha ao analisar canal do telegram');
      await ctx.reply(`❌ Erro ao ler o canal: ${(e as Error).message}`);
      return;
    }
    if (!ana.total) {
      await ctx.reply(`Não achei vídeos em *${ana.titulo}*.`, { parse_mode: 'Markdown' });
      return;
    }
    pendentes.set(chatId, {
      link, titulo: ana.titulo, total: ana.total,
      brutos: ana.itens,  // [28/10/2026] guarda p/ a IA segmentar sem reler o canal
    });
    const amostra = ana.amostra.slice(0, 6).map((a) => `• ${a}`).join('\n');
    await ctx.reply(
      `🎬 Canal *${ana.titulo}* — *${ana.total}* vídeo(s).\n\nExemplos:\n${amostra}\n\nÉ filme ou série?`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎞️ Filme', callback_data: 'canal:kind:m' }],
            [{ text: '📺 Série', callback_data: 'canal:kind:s' }],
          ],
        },
      },
    );
  };

  /**
   * [28/10/2026] Resumo do que a IA achou: N séries, episódios por temporada.
   * Uma linha por série, limitada a ~20 (canais gigante não inundam o Telegram).
   */
  const resumoSeriesIA = (series: SerieIA[]): string =>
    series.slice(0, 20).map((s) => {
      const temps = Object.entries(s.temporadas)
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([t, n]) => `T${t}: ${n}`)
        .join(' · ');
      return `• *${s.titulo}* — ${s.total} ep(s)${temps ? ` (${temps})` : ''}`;
    }).join('\n') + (series.length > 20 ? `\n_…e mais ${series.length - 20} séries_` : '');

  // ---------- callback: tipo (filme/série) → pergunta categoria ----------
  const CATEGORIAS_POR_PAGINA = 12;
  const semAcento = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  /**
   * Desenha o seletor de categorias do import. Antes mostrava só as 12 maiores,
   * então categorias como "Guerra"/"Faroeste" (fora do top 12 por volume) ficavam
   * invisíveis. Agora é paginado (todas alcançáveis) e tem busca por nome.
   */
  const mostrarCategoriasCanal = async (ctx: Context, chatId: number, pagina: number) => {
    const p = pendentes.get(chatId);
    if (!p?.kind) { await safeAnswer(ctx, 'Importação expirada. Envie o link de novo.'); return; }
    const todas = await listCategories(p.kind);
    const totalPaginas = Math.max(1, Math.ceil(todas.length / CATEGORIAS_POR_PAGINA));
    const pag = Math.min(Math.max(1, pagina), totalPaginas);
    const fatia = todas.slice((pag - 1) * CATEGORIAS_POR_PAGINA, pag * CATEGORIAS_POR_PAGINA);
    const linhas = fatia.map((c) => [{ text: `${c.name} (${c.total})`, callback_data: `canal:cat:${c.slug}` }]);
    const nav: Array<Array<{ text: string; callback_data: string }>> = [];
    if (totalPaginas > 1) {
      const linha: Array<{ text: string; callback_data: string }> = [];
      if (pag > 1) linha.push({ text: '⬅️ Anterior', callback_data: `canal:catpag:${pag - 1}` });
      linha.push({ text: `${pag}/${totalPaginas}`, callback_data: `canal:catpag:${pag}` });
      if (pag < totalPaginas) linha.push({ text: 'Próxima ➡️', callback_data: `canal:catpag:${pag + 1}` });
      nav.push(linha);
    }
    const kb = [
      ...linhas,
      ...nav,
      [{ text: '🔎 Buscar pelo nome', callback_data: 'canal:cat:buscar' }],
      [{ text: '➕ Criar categoria nova', callback_data: 'canal:cat:nova' }],
      [{ text: '🎭 Seguir gênero (TMDB → categoria existente)', callback_data: 'canal:cat:tmdb' }],
    ];
    await ctx.editMessageText(
      `🏷️ Em qual categoria entram os *${p.total}* vídeo(s) de *${p.titulo}*?\n\n` +
      `São *${todas.length}* categorias — use *Próxima ➡️* ou *🔎 Buscar pelo nome*.\n` +
      `_Ou toque em "Seguir gênero": o TMDB descobre o gênero e o item entra na categoria ` +
      `já criada correspondente (só cria uma nova se o gênero não existir)._`,
      { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } },
    ).catch((e) => logger.error({ err: (e as Error).message }, 'erro ao mostrar categorias do canal'));
  };

  bot.callbackQuery(/^canal:kind:(m|s)$/, async (ctx) => {
    const chatId = ctx.chat?.id ?? 0;
    const p = pendentes.get(chatId);
    if (!p) { await safeAnswer(ctx, 'Envie o link de novo.'); return; }
    p.kind = ctx.match[1] as 'm' | 's';
    pendentes.set(chatId, p);
    // Responde NA HORA, antes da consulta (a query expira se demorar).
    await safeAnswer(ctx);

    // [28/10/2026] SÉRIE: antes de perguntar categoria, a IA lê o canal inteiro
    // (nomes + descrições já lidos na análise) e segmenta: quantas séries, de
    // qual temporada é cada vídeo e quantos episódios por temporada. Canal com
    // VÁRIAS séries (ex.: hesoundofmagic) deixava de reconhecer tudo porque o
    // import antigo só olhava "SxxExx no nome do arquivo".
    if (p.kind === 's' && p.brutos?.length) {
      await ctx.reply('🤖 Analisando as séries do canal com IA... isso pode levar um minuto.')
        .catch(() => undefined);
      try {
        const mapa = await segmentarSeries(
          p.brutos.map((b) => ({ chave: b.ref, arquivo: b.arquivo, descricao: b.descricao })),
        );
        const series = agruparSeriesIA(p.brutos, mapa.size ? mapa : undefined);
        p.mapaIA = mapa.size ? mapa : undefined;
        p.seriesIA = series;
        pendentes.set(chatId, p);
        if (series.length > 1) {
          const kb: Array<Array<{ text: string; callback_data: string }>> = [
            [{ text: '🏷️ Todas numa categoria (escolher)', callback_data: 'canal:mod:todas' }],
            [{ text: '🤖 Categoria por série (IA)', callback_data: 'canal:mod:porserie' }],
          ];
          await ctx.reply(
            `🤖 *Canal ${p.titulo}*\n\n` +
            `Encontrei *${series.length} séries* — *${p.total}* vídeo(s).\n\n` +
            `${resumoSeriesIA(series)}\n\n` +
            `Como enviar?`,
            { parse_mode: 'Markdown', reply_markup: { inline_keyboard: kb } },
          );
          return;
        }
        // 0 ou 1 série: segue no fluxo normal (pergunta de categoria).
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'segmentação IA do canal falhou; seguindo no fluxo clássico');
      }
    }
    await mostrarCategoriasCanal(ctx, chatId, 1);
  });

  // [28/10/2026] Escolha do modo de envio das séries segmentadas pela IA.
  bot.callbackQuery(/^canal:mod:(todas|porserie)$/, async (ctx) => {
    const chatId = ctx.chat?.id ?? 0;
    const p = pendentes.get(chatId);
    if (!p || !p.seriesIA) { await safeAnswer(ctx, 'Importação expirada. Envie o link de novo.'); return; }
    await safeAnswer(ctx);
    if (ctx.match[1] === 'todas') {
      // Todas as séries do canal numa categoria só: fluxo clássico (escolher).
      await mostrarCategoriasCanal(ctx, chatId, 1);
      return;
    }
    // IA decide a categoria EXISTENTE de cada série.
    await executarImportCanal(ctx, chatId, { modo: 'serie_ia' });
  });

  bot.callbackQuery(/^canal:catpag:(\d+)$/, async (ctx) => {
    await safeAnswer(ctx);
    await mostrarCategoriasCanal(ctx, ctx.chat?.id ?? 0, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^canal:cat:tmdb$/, async (ctx) => {
    await executarImportCanal(ctx, ctx.chat?.id ?? 0, { modo: 'tmdb' });
  });

  bot.callbackQuery(/^canal:cat:nova$/, async (ctx) => {
    const chatId = ctx.chat?.id ?? 0;
    const p = pendentes.get(chatId);
    if (!p) { await safeAnswer(ctx, 'Envie o link de novo.'); return; }
    p.esperandoNome = true;
    pendentes.set(chatId, p);
    await safeAnswer(ctx);
    await ctx.editMessageText('✍️ Envie o nome da categoria (ex.: *Mazzaropi*):', { parse_mode: 'Markdown' })
      .catch((e) => logger.error({ err: (e as Error).message }, 'erro ao pedir nome da categoria'));
  });

  bot.callbackQuery(/^canal:cat:buscar$/, async (ctx) => {
    const chatId = ctx.chat?.id ?? 0;
    const p = pendentes.get(chatId);
    if (!p) { await safeAnswer(ctx, 'Envie o link de novo.'); return; }
    p.esperandoBusca = true;
    pendentes.set(chatId, p);
    await safeAnswer(ctx);
    await ctx.editMessageText('🔎 *Qual o nome da categoria?* (ex.: Guerra)', { parse_mode: 'Markdown' })
      .catch((e) => logger.error({ err: (e as Error).message }, 'erro ao pedir busca de categoria'));
  });

  bot.callbackQuery(/^canal:cat:([\w-]+)$/, async (ctx) => {
    const slug = ctx.match[1];
    const chatId = ctx.chat?.id ?? 0;
    const p = pendentes.get(chatId);
    if (!p) { await safeAnswer(ctx, 'Envie o link de novo.'); return; }
    const cats = await listCategories(p.kind ?? 'm');
    const cat = cats.find((c) => c.slug === slug);
    await executarImportCanal(ctx, chatId, { modo: 'existente', slug, nome: cat?.name ?? slug });
  });

  bot.hears(/https?:\/\/\S+/i, async (ctx) => {
    const text = ctx.message?.text ?? '';
    const link = text.match(/https?:\/\/\S+/i)?.[0];
    if (!link) return;
    await ctx.replyWithChatAction('typing').catch(() => undefined);

    // Link de um canal do Telegram (t.me/...): NÃO é playlist, então analisa o
    // canal e pergunta tipo/categoria antes de importar (fonte fixa tgchan:).
    if (extrairCanalDoLink(link)) {
      await iniciarImportCanal(ctx, link);
      return;
    }

    await importarUrl(ctx, link);
  });

  // Captura o nome da categoria quando o usuário escolheu "Criar categoria nova".
  // Precisa vir ANTES do catch-all hears(/.*/); se não estiver esperando nome,
  // repassa (next) para os handlers de sempre continuarem funcionando.
  bot.on('message:text', async (ctx, next) => {
    const chatId = ctx.chat?.id ?? 0;
    const p = pendentes.get(chatId);
    if (!p) { await next(); return; }
    // Busca de categoria do import de canal: o usuário digitou o nome.
    if (p.esperandoBusca) {
      p.esperandoBusca = false;
      pendentes.set(chatId, p);
      const termo = ctx.message.text.trim();
      if (!termo) { await next(); return; }
      const alvo = semAcento(termo);
      const cats = await listCategories(p.kind ?? 'm');
      const achadas = cats.filter((c) => semAcento(c.name).includes(alvo) || semAcento(c.slug).includes(alvo));
      if (!achadas.length) {
        await ctx.reply(
          `🔎 Nada com *${termo}*. Tente outro nome (ex.: *Guerra*) ou toque em *Criar categoria nova*.`,
          { parse_mode: 'Markdown' },
        );
        return;
      }
      const linhas = achadas.slice(0, 30).map((c) => [{ text: `${c.name} (${c.total})`, callback_data: `canal:cat:${c.slug}` }]);
      await ctx.reply(`🏷️ Categorias com *${termo}*:`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: linhas } });
      return;
    }
    if (!p.esperandoNome) { await next(); return; }
    const nome = ctx.message.text.trim();
    if (!nome) { await next(); return; }
    await executarImportCanal(ctx, chatId, { modo: 'nova', nome });
  });

  // ---------- busca ----------
  const mostrarNada = async (ctx: Context, titulo: string, editar: boolean) => {
    const aviso = `🔎 *${titulo}*\n\nNada encontrado.`;
    if (editar) await ctx.editMessageText(aviso, { parse_mode: 'Markdown' });
    else await ctx.reply(aviso, { parse_mode: 'Markdown' });
  };

  /** Envia/edita resultados paginados de uma busca por título (sem temporada). */
  const enviarResultadosBusca = async (ctx: Context, busca: string, rotuloBusca: string, pagina: number, editar: boolean) => {
    const total = await countForPlaylist({ search: busca });
    const totalPaginas = paginaDe(total);
    const p = Math.min(Math.max(1, pagina), totalPaginas);
    const entradas = await listForPlaylist({ search: busca, limit: POR_PAGINA, offset: (p - 1) * POR_PAGINA });
    const texto = `🔎 *${rotuloBusca}*\n\n${lista(entradas)}\n\nPágina ${p}/${totalPaginas} — ${total} resultados`;
    const teclado = {
      inline_keyboard: [
        ...botoesItens(entradas),
        ...linhaNavegar('busca', busca, p, totalPaginas),
        [{ text: '⬅️ Voltar', callback_data: 'menu' }],
      ],
    };
    if (editar) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: teclado });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: teclado });
  };

  /** Tela de escolha de temporada de uma série (mesma dos botões shw:). */
  const enviarShow = async (ctx: Context, seriesId: number, editar: boolean) => {
    const show = await getShow(seriesId);
    const seasons = await listSeasonsByShow(seriesId);
    // Categoria e status geral da série (pela primeira temporada/episódio).
    const cats = await q<{ name: string }>(`SELECT c.name FROM categories c JOIN video_categories vc ON vc.category_id = c.id JOIN episodes e ON e.video_id = vc.video_id JOIN seasons se ON se.id = e.season_id WHERE se.series_id = $1 LIMIT 1`, [seriesId]);
    const catNome = cats.rows[0]?.name ?? '';
    const totalEps = seasons.reduce((a, s) => a + s.eps, 0);
    const totalOk = seasons.reduce((a, s) => a + s.ok, 0);
    const statusStr = totalOk === totalEps ? '✅ Completa' : `⏳ ${totalOk}/${totalEps} episódios`;
    const catStr = catNome ? ` · ${catNome}` : '';
    const texto = `📺 *${show?.title ?? 'Série'}*${show?.year ? ` (${show.year})` : ''}${catStr}\n${statusStr}\n\nEscolha a temporada:`;
    const kb = seasons.map((t) => [{ text: `📁 Temporada ${t.number} (${t.ok}/${t.eps})${t.ok === t.eps ? ' ✅' : ''}`, callback_data: `sht:${seriesId}:${t.number}` }]);
    const teclado = { inline_keyboard: comVoltar(kb) };
    if (editar) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: teclado });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: teclado });
  };

  /** Tela de episódios de uma temporada (reaproveita os botões shp: p/ paginar). */
  const enviarTemporadaShow = async (ctx: Context, seriesId: number, temporada: number, editar: boolean) => {
    const seasons = await listSeasonsByShow(seriesId);
    const show = await getShow(seriesId);
    const cats = await q<{ name: string }>(`SELECT c.name FROM categories c JOIN video_categories vc ON vc.category_id = c.id JOIN episodes e ON e.video_id = vc.video_id JOIN seasons se ON se.id = e.season_id WHERE se.series_id = $1 LIMIT 1`, [seriesId]);
    const catNome = cats.rows[0]?.name ?? '';
    const catStr = catNome ? ` · ${catNome}` : '';
    // Temporada pedida mas inexistente → mostra o seletor p/ o usuário escolher.
    if (!seasons.some((s) => s.number === temporada)) { await enviarShow(ctx, seriesId, editar); return; }
    const total = await countEpisodesByShow(seriesId, temporada);
    const totalPaginas = paginaDe(total);
    const entradas = await listEpisodesByShow(seriesId, temporada, POR_PAGINA, 0);
    const texto = `📺 *${show?.title ?? 'Série'}*${catStr} — Temporada ${temporada}\n\n${lista(entradas)}\n\nPágina 1/${totalPaginas} — ${total} episódios`;
    const teclado = {
      inline_keyboard: [
        ...botoesItens(entradas),
        ...linhaNavegar('shp', `${seriesId}:${temporada}`, 1, totalPaginas),
        [{ text: '⬅️ Voltar à série', callback_data: `shw:${seriesId}` }],
      ],
    };
    if (editar) await ctx.editMessageText(texto, { parse_mode: 'Markdown', reply_markup: teclado });
    else await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: teclado });
  };

  /**
   * Quando a busca direta falha, a IA interpreta a consulta com base em títulos
   * REAIS do catálogo (candidatos por trigram + palavra-chave). Devolve o caminho
   * a seguir ou null se nada casar. Nunca derruba o fluxo.
   */
  const resolverComIA = async (consulta: string): Promise<{ titulo: string; temporada: number | null; seriesId: number | null } | null> => {
    try {
      const candidatos = await buscarCandidatos(consulta);
      if (!candidatos.length) return null;
      const r = await resolverConsulta(consulta, candidatos);
      if (!r) return null;
      // confirma no banco se o título escolhido é uma série (aí dá p/ ir à temporada)
      const seriesId = await findShowByTitle(r.candidato.title);
      logger.info({ consulta, escolhido: r.candidato.title, tipo: r.candidato.tipo, temporada: r.temporada, seriesId }, 'busca resolvida com IA');
      return { titulo: r.candidato.title, temporada: r.temporada, seriesId };
    } catch (e) {
      logger.warn({ err: (e as Error).message, consulta }, 'falha ao resolver consulta com IA');
      return null;
    }
  };

  /** Monta a resposta paginada de uma busca. */
  const responderBusca = async (ctx: Context, termo: string, editar = false) => {
    const titulo = tituloLimpo(termo).replace(/\s+/g, ' ').trim();
    // Busca e paginação usam o mesmo termo do botão: se a página 1 buscasse o
    // texto cheio e a 2ª o cortado, o usuário veria resultados diferentes.
    const limpo = cortado(titulo);
    if (!limpo) return;
    await ctx.replyWithChatAction('typing').catch(() => undefined);

    // 1) Caminho rápido (sem IA): LIKE direto com o termo inteiro.
    const direto = await countForPlaylist({ search: limpo });
    if (direto > 0) { await enviarResultadosBusca(ctx, limpo, titulo, 1, editar); return; }

    // 2) Não achou → a IA interpreta a consulta ("temporada 2 de X", erro de digitação…).
    await ctx.replyWithChatAction('typing').catch(() => undefined);
    const r = await resolverComIA(titulo);
    if (!r) { await mostrarNada(ctx, titulo, editar); return; }

    // 3a) Virou série → tela de temporada ou de escolha de temporada.
    if (r.seriesId) {
      if (r.temporada != null) await enviarTemporadaShow(ctx, r.seriesId, r.temporada, editar);
      else await enviarShow(ctx, r.seriesId, editar);
      return;
    }

    // 3b) Virou um título limpo (filme) → busca normal com a grafia corrigida.
    const limpoIA = cortado(r.titulo);
    const total = await countForPlaylist({ search: limpoIA });
    if (!total) { await mostrarNada(ctx, titulo, editar); return; }
    await enviarResultadosBusca(ctx, limpoIA, r.titulo, 1, editar);
  };

  bot.command('buscar', async (ctx) => {
    const termo = (ctx.match ?? '').trim();
    if (!termo) return ctx.reply('Uso: /buscar <filme ou série>');
    await responderBusca(ctx, termo);
  });

  // Texto solto também busca, para não obrigar a decorar o comando.
  bot.hears(/.*/, async (ctx) => {
    const msg = ctx.message as Message | undefined;
    const text = msg?.text;
    if (!text || text.startsWith('/')) return;
    await responderBusca(ctx, text);
  });

  // ---------- playlists m3u ----------
  // Mesmo motivo dos filmes: .m3u como botão de URL não baixa no navegador
  // embutido. O callback manda o link como texto, que o usuário abre no app
  // que quiser.
  bot.callbackQuery(/^m3u:(filmes|series|todos)$/, async (ctx) => {
    const tipo = ctx.match[1] as 'filmes' | 'series' | 'todos';
    const nome = tipo === 'filmes' ? 'Filmes' : tipo === 'series' ? 'Séries' : 'Todos';
    const url = `${config.vodDomain}/playlist/${tipo}.m3u`;
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `📋 *Playlist de ${nome}*\n\n🔗 ${url}\n\nAbra no VLC, IPTV ou Kodi.`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [{ text: '⬇️ Baixar .m3u', url }],
            [{ text: '⬅️ Voltar', callback_data: 'menu' }],
          ],
        },
      },
    );
  });

  bot.callbackQuery('playlists', async (ctx) => {
    await ctx.answerCallbackQuery();
    const kb: InlineKeyboardButton[][] = [
      [{ text: '🎬 Filmes', callback_data: 'm3u:filmes' }, { text: '📺 Séries', callback_data: 'm3u:series' }],
      [{ text: '⭐ Todos', callback_data: 'm3u:todos' }],
      [{ text: '📊 Filmes disponíveis', callback_data: 'disp:m:1' }, { text: '📊 Séries disponíveis', callback_data: 'disp:s:1' }],
      [{ text: '🗂 Playlists importadas (priorizar/desativar)', callback_data: 'fontes' }],
    ];
    await ctx.reply('📋 *Playlists M3U*\n\nEscolha uma:', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: comVoltar(kb) },
    });
  });

  // ---------- disponíveis / upload concluído ----------
  const POR_DISP = 10;
  bot.callbackQuery(/^disp:m(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const pagina = Math.max(1, Number(ctx.match[1] ?? '1'));
    const cats = await listMovieAvailabilityByCategory();
    const total = cats.reduce((acc, c) => acc + c.available, 0);
    const paginas = Math.max(1, Math.ceil(cats.length / POR_DISP));
    const pg = Math.min(pagina, paginas);
    const fatia = cats.slice((pg - 1) * POR_DISP, pg * POR_DISP);
    let texto = `🎬 *Filmes disponíveis*\n\nTotal: *${total}* filmes já enviados e disponíveis.\nCategorias: *${cats.length}*\n\n`;
    if (!fatia.length) texto += '_Nenhum filme disponível._';
    for (const c of fatia) {
      texto += `• *${escMd(rotulo(c.name))}*: ${c.available} disponível(is)\n`;
    }
    const linhas: InlineKeyboardButton[][] = [];
    if (paginas > 1) {
      const nav: InlineKeyboardButton[] = [];
      if (pg > 1) nav.push({ text: '◀️', callback_data: `disp:m:${pg - 1}` });
      nav.push({ text: `${pg}/${paginas}`, callback_data: 'noop' });
      if (pg < paginas) nav.push({ text: '▶️', callback_data: `disp:m:${pg + 1}` });
      linhas.push(nav);
    }
    linhas.push([{ text: '📊 Séries disponíveis', callback_data: 'disp:s:1' }]);
    linhas.push([{ text: '⬅️ Playlists', callback_data: 'playlists' }]);
    const opts = { parse_mode: 'Markdown' as const, reply_markup: { inline_keyboard: linhas } };
    const editado = ctx.callbackQuery?.message ? await ctx.editMessageText(texto, opts).then(() => true).catch(() => false) : false;
    if (!editado) await ctx.reply(texto, opts);
  });

  bot.callbackQuery(/^disp:s(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const pagina = Math.max(1, Number(ctx.match[1] ?? '1'));
    const cats = await listSeriesAvailabilityByCategory();
    const totalSeries = cats.reduce((acc, c) => acc + c.series_available, 0);
    const totalEps = cats.reduce((acc, c) => acc + c.episodes_available, 0);
    const paginas = Math.max(1, Math.ceil(cats.length / POR_DISP));
    const pg = Math.min(pagina, paginas);
    const fatia = cats.slice((pg - 1) * POR_DISP, pg * POR_DISP);
    let texto = `📺 *Séries disponíveis por categoria*\n\nTotal: *${totalSeries}* série(s) / *${totalEps}* episódio(s) disponível(is).\nCategorias: *${cats.length}*\n\nSelecione uma categoria:\n\n`;
    if (!fatia.length) texto += '_Nenhuma série disponível._';
    const linhas: InlineKeyboardButton[][] = fatia.map((c) => ([{
      text: `📁 ${rotulo(c.name)} (${c.series_available} séries / ${c.episodes_available} eps)`,
      callback_data: `disp:sc:${c.slug}:1`,
    }]));
    if (paginas > 1) {
      const nav: InlineKeyboardButton[] = [];
      if (pg > 1) nav.push({ text: '◀️', callback_data: `disp:s:${pg - 1}` });
      nav.push({ text: `${pg}/${paginas}`, callback_data: 'noop' });
      if (pg < paginas) nav.push({ text: '▶️', callback_data: `disp:s:${pg + 1}` });
      linhas.push(nav);
    }
    linhas.push([{ text: '📊 Filmes disponíveis', callback_data: 'disp:m:1' }]);
    linhas.push([{ text: '⬅️ Playlists', callback_data: 'playlists' }]);
    const opts = { parse_mode: 'Markdown' as const, reply_markup: { inline_keyboard: linhas } };
    const editado = ctx.callbackQuery?.message ? await ctx.editMessageText(texto, opts).then(() => true).catch(() => false) : false;
    if (!editado) await ctx.reply(texto, opts);
  });

  bot.callbackQuery(/^disp:sc:([\w-]+)(?::(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const slug = ctx.match[1];
    const pagina = Math.max(1, Number(ctx.match[2] ?? '1'));
    const shows = await listSeriesSeasonAvailabilityByCategory(slug);
    const totalOk = shows.reduce((acc, sh) => acc + sh.seasons.reduce((a, t) => a + t.ok, 0), 0);
    const paginas = Math.max(1, Math.ceil(shows.length / POR_DISP));
    const pg = Math.min(pagina, paginas);
    const fatia = shows.slice((pg - 1) * POR_DISP, pg * POR_DISP);
    const nomeCat = await nomeDaCategoria('s', slug).catch(() => slug);
    let texto = `📺 *${escMd(nomeCat)}*\n\nSéries: *${shows.length}* | Episódios disponíveis: *${totalOk}*\n\n`;
    if (!fatia.length) texto += '_Nenhuma série disponível nesta categoria._';
    for (const sh of fatia) {
      const nome = escMd(rotulo(sh.title + (sh.year ? ` (${sh.year})` : '')));
      const temps = sh.seasons.filter((t) => t.ok > 0).map((t) => `T${t.number}: ${t.ok}/${t.total}`).join(' | ');
      const linha = `*${nome}*\n${temps || '_sem temporada disponível_'}\n\n`;
      if ((texto + linha).length > 3800) { texto += '_...lista truncada, use paginação._\n'; break; }
      texto += linha;
    }
    const linhas: InlineKeyboardButton[][] = [];
    if (paginas > 1) {
      const nav: InlineKeyboardButton[] = [];
      if (pg > 1) nav.push({ text: '◀️', callback_data: `disp:sc:${slug}:${pg - 1}` });
      nav.push({ text: `${pg}/${paginas}`, callback_data: 'noop' });
      if (pg < paginas) nav.push({ text: '▶️', callback_data: `disp:sc:${slug}:${pg + 1}` });
      linhas.push(nav);
    }
    linhas.push([{ text: '⬅️ Categorias', callback_data: 'disp:s:1' }]);
    linhas.push([{ text: '⬅️ Playlists', callback_data: 'playlists' }]);
    const opts = { parse_mode: 'Markdown' as const, reply_markup: { inline_keyboard: linhas } };
    const editado = ctx.callbackQuery?.message ? await ctx.editMessageText(texto, opts).then(() => true).catch(() => false) : false;
    if (!editado) await ctx.reply(texto, opts);
  });

  // ---------- playlists importadas (fontes) ----------
  const POR_FONTE = 6;

  const telaFontes = async (pagina = 1): Promise<{ texto: string; teclado: InlineKeyboardButton[][] }> => {
    const fontes = await listarFontes();
    const prioridade = fontes.find((f) => f.priority);
    const paginas = Math.max(1, Math.ceil(fontes.length / POR_FONTE));
    const pg = Math.min(Math.max(1, pagina), paginas);
    const visiveis = fontes.slice((pg - 1) * POR_FONTE, (pg - 1) * POR_FONTE + POR_FONTE);
    let texto = '🗂 *Playlists importadas*\n\n';
    texto += prioridade
      ? `⭐ Priorizada: *${escMd(rotulo(prioridade.nome))}*\n`
      : '⭐ Nenhuma playlist priorizada.\n';
    texto += 'Toque em uma playlist para priorizar, desativar ou reativar.\n\n';
    if (!fontes.length) texto += '_Nenhuma playlist importada._';
    const linhas: InlineKeyboardButton[][] = visiveis.map((f) => [
      {
        text: `${f.priority ? '⭐' : f.active ? '📥' : '⛔'} ${rotulo(f.nome)} — ${f.pendentes} pend.`,
        callback_data: `fonte:${f.id}`,
      },
    ]);
    if (paginas > 1) {
      const nav: InlineKeyboardButton[] = [];
      if (pg > 1) nav.push({ text: '◀️', callback_data: `fontes:${pg - 1}` });
      nav.push({ text: `${pg}/${paginas}`, callback_data: 'noop' });
      if (pg < paginas) nav.push({ text: '▶️', callback_data: `fontes:${pg + 1}` });
      linhas.push(nav);
    }
    linhas.push([{ text: '⬅️ Voltar', callback_data: 'menu' }]);
    return { texto, teclado: linhas };
  };

  const telaFonte = async (id: number): Promise<{ texto: string; teclado: InlineKeyboardButton[][] } | null> => {
    const f = await fontePorId(id);
    if (!f) return null;
    let texto = `🗂 *${escMd(rotulo(f.nome))}*\n\n`;
    if (f.priority) texto += '⭐ *Priorizada*\n';
    texto += f.active ? '✅ Ativa\n' : '⛔ *Desativada (não envia)*\n';
    texto += `Importação: *${escMd(f.status)}*`;
    if (f.import_status === 'RUNNING') texto += ` — ${f.import_done}/${f.import_total}`;
    texto += '\n';
    texto += `Itens: *${f.itens}* | Vídeos: *${f.videos}*\n`;
    texto += `Pendentes: *${f.pendentes}* (${f.suspensos} aguardando fonte)\n`;
    texto += `Concluídos: *${f.concluidos}* | Falhados: *${f.falhados}*\n`;
    if (f.ultima_importacao) texto += `Última importação: ${escMd(f.ultima_importacao)}\n`;
    if (f.erro) texto += `\n⚠️ ${escMd(f.erro.slice(0, 300))}\n`;
    const linhas: InlineKeyboardButton[][] = [];
    if (f.active && !f.priority) {
      linhas.push([{ text: '⭐ Priorizar esta playlist', callback_data: `fonte:prio:${f.id}` }]);
    }
    if (f.priority) {
      linhas.push([{ text: '❌ Remover prioridade', callback_data: 'fonte:unprio' }]);
    }
    if (f.active) {
      linhas.push([{ text: '⛔ Desativar (não envia mais)', callback_data: `fonte:offask:${f.id}` }]);
    } else {
      linhas.push([{ text: '♻️ Reativar', callback_data: `fonte:on:${f.id}` }]);
    }
    linhas.push([{ text: '⬅️ Voltar', callback_data: 'fontes' }]);
    return { texto, teclado: linhas };
  };

  const mostrar = async (
    ctx: Context,
    texto: string,
    teclado: InlineKeyboardButton[][],
  ): Promise<void> => {
    const t = ctx.callbackQuery?.message;
    if (t) {
      await ctx
        .editMessageText(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } })
        .catch(() => undefined);
    } else {
      await ctx.reply(texto, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: teclado } });
    }
  };

  bot.callbackQuery(/^fontes(?::(\d+))?$/, async (ctx) => {
    // Responde IMEDIATAMENTE para não expirar o callback (Telegram dá ~15s).
    await ctx.answerCallbackQuery().catch(() => undefined);
    if (!(await soAdmin(ctx))) return;
    const { texto, teclado } = await telaFontes(Number(ctx.match?.[1] ?? 1));
    await mostrar(ctx, texto, teclado);
  });

  bot.callbackQuery(/^fonte:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => undefined);
    if (!(await soAdmin(ctx))) return;
    const tela = await telaFonte(Number(ctx.match[1]));
    if (!tela) {
      await ctx.reply('Playlist não encontrada.').catch(() => undefined);
      return;
    }
    await mostrar(ctx, tela.texto, tela.teclado);
  });

  bot.callbackQuery(/^fonte:prio:(\d+)$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const id = Number(ctx.match[1]);
    const f = await definirPrioridadeFonte(id);
    if (!f) {
      await ctx.answerCallbackQuery({ text: 'reative a playlist antes de priorizar', show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery('playlist priorizada');
    if (f.itens === 0) {
      await ctx
        .reply(
          `⚠️ *${escMd(rotulo(f.nome))}* está priorizada, mas ainda não tem itens importados. A prioridade só terá efeito depois da importação.`,
          { parse_mode: 'Markdown' },
        )
        .catch(() => undefined);
    }
    const tela = await telaFonte(id);
    if (tela) await mostrar(ctx, tela.texto, tela.teclado);
  });

  bot.callbackQuery(/^fonte:unprio$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    await limparPrioridadeFonte();
    const { texto, teclado } = await telaFontes(1);
    await ctx.answerCallbackQuery('prioridade removida');
    await mostrar(ctx, texto, teclado);
  });

  bot.callbackQuery(/^fonte:offask:(\d+)$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const f = await fontePorId(Number(ctx.match[1]));
    await ctx.answerCallbackQuery();
    if (!f) return;
    await mostrar(
      ctx,
      `⚠️ *Desativar ${escMd(rotulo(f.nome))}?*\n\n` +
        `Ela deixa de ser usada para *novos envios*. Os *${f.pendentes}* vídeo(s) pendentes continuam no banco e voltam se você reativar.\n` +
        `Os *${f.concluidos}* já concluídos continuam no player; nada é apagado.`,
      [
        [{ text: '⛔ Sim, desativar', callback_data: `fonte:off:${f.id}` }],
        [{ text: '❌ Cancelar', callback_data: `fonte:${f.id}` }],
      ],
    );
  });

  bot.callbackQuery(/^fonte:off:(\d+)$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const f = await definirFonteAtiva(Number(ctx.match[1]), false);
    await ctx.answerCallbackQuery(f ? 'playlist desativada' : 'não encontrada');
    const tela = f ? await telaFonte(f.id) : null;
    if (tela) await mostrar(ctx, tela.texto, tela.teclado);
  });

  bot.callbackQuery(/^fonte:on:(\d+)$/, async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const f = await definirFonteAtiva(Number(ctx.match[1]), true);
    await ctx.answerCallbackQuery(f ? 'playlist reativada' : 'não encontrada');
    const tela = f ? await telaFonte(f.id) : null;
    if (tela) await mostrar(ctx, tela.texto, tela.teclado);
  });

  bot.command('fontes', async (ctx) => {
    if (!(await soAdmin(ctx))) return;
    const { texto, teclado } = await telaFontes(1);
    await mostrar(ctx, texto, teclado);
  });

  // ---------- /filmes e /series ----------
  bot.command('filmes', async (ctx) => {
    const cats = await listCategories('m');
    const kb = cats.map((c) => [{ text: `${c.name} (${c.total})`, callback_data: `list:m:${c.slug}` }]);
    await ctx.reply('🎬 *Filmes por gênero*', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: comVoltar(kb) },
    });
  });
  bot.command('series', async (ctx) => {
    const cats = await listCategories('s');
    const kb = cats.map((c) => [{ text: `${c.name} (${c.total})`, callback_data: `list:s:${c.slug}` }]);
    await ctx.reply('📺 *Séries por gênero*', {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: comVoltar(kb) },
    });
  });


  bot.command('pause', async (ctx) => {
    if (ctx.from?.id !== config.adminTgId) return;
    const r = getRedis();
    await r.set('vod:pausa', '1');
    await ctx.reply('⏸️ Sistema pausado. Novos downloads não serão enfileirados. Jobs ativos continuam rodando.');
  });
  bot.command('resume', async (ctx) => {
    if (ctx.from?.id !== config.adminTgId) return;
    const r = getRedis();
    await r.set('vod:pausa', '0');
    await ctx.reply('▶️ Sistema retomado. Alimentador voltou a enfileirar.');
  });
  bot.callbackQuery(/^pause$/, async (ctx) => {
    if (!(await (async () => ctx.from?.id === config.adminTgId ? true : (await ctx.answerCallbackQuery('só o administrador').catch(()=>undefined), false))())) return;
    await ctx.answerCallbackQuery('pausando…');
    const r = getRedis();
    await r.set('vod:pausa', '1');
    await ctx.reply('⏸️ Sistema pausado. Novos downloads não serão enfileirados.');
  });
  bot.callbackQuery(/^resume$/, async (ctx) => {
    if (!(await (async () => ctx.from?.id === config.adminTgId ? true : (await ctx.answerCallbackQuery('só o administrador').catch(()=>undefined), false))())) return;
    await ctx.answerCallbackQuery('retomando…');
    const r = getRedis();
    await r.set('vod:pausa', '0');
    await ctx.reply('▶️ Sistema retomado.');
  });

  // listar séries (shows) dentro de uma categoria de série
  // [28/10/2026] Antes: listShows() (todas as séries) + checagem categoria a
  // categoria, série por série, limitada às 200 primeiras alfabéticas. O botão
  // da categoria dizia "(15)" mas ao clicar aparecia outra contagem (ex.: 5) e
  // séries reais ficavam de fora. Agora é UMA query no banco (listShowsCategoria).
  bot.callbackQuery(/^lst:s:([\w-]+)$/, async (ctx) => {
    try {
      const slug = ctx.match[1];
      const filt = await listShowsCategoria(slug);
      await ctx.answerCallbackQuery();
      if (!filt.length) {
        await ctx.editMessageText('📺 *Nenhuma série completa nesta categoria.*', {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar às categorias', callback_data: 'cat:s' }]] },
        });
        return;
      }
      const kb = filt.map((s) => [{
        text: `📺 ${s.title}${s.year ? ` (${s.year})` : ''} (${s.eps_ok}/${s.eps_total})`,
        callback_data: `shw:${s.series_id}`,
      }]);
      await ctx.editMessageText('📺 *Séries desta categoria*\n\nEscolha a série:', {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: comVoltar(kb) },
      });
    } catch (e) {
      await ctx.answerCallbackQuery();
      await ctx.reply(`❌ Erro: ${(e as Error).message.slice(0, 120)}`);
    }
  });

  bot.callbackQuery(/^shw:(\d+)$/, async (ctx) => {
    try {
      const seriesId = Number(ctx.match[1]);
    const show = await getShow(seriesId);
    const seasons = await listSeasonsByShow(seriesId);
    if (!seasons.length) {
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(`📺 *${show?.title ?? 'Série'}*\n\nNenhuma temporada encontrada.`, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar', callback_data: 'cat:s' }]] },
      });
      return;
    }
    await ctx.answerCallbackQuery();
    const kb = seasons.map((t) => [{
      text: `📁 Temporada ${t.number} (${t.ok}/${t.eps})`,
      callback_data: `sht:${seriesId}:${t.number}`,
    }]);
    await ctx.editMessageText(`📺 *${show?.title ?? 'Série'}*${show?.year ? ` (${show.year})` : ''}\n\nEscolha a temporada:`, {
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: comVoltar(kb) },
    });
    } catch (e) {
      await ctx.answerCallbackQuery();
      await ctx.reply(`❌ Erro ao abrir série: ${(e as Error).message.slice(0, 120)}`);
    }
  });

  bot.callbackQuery(/^sht:(\d+):(\d+)$/, async (ctx) => {
    const seriesId = Number(ctx.match[1]);
    const season = Number(ctx.match[2]);
    const show = await getShow(seriesId);
    const total = await countEpisodesByShow(seriesId, season);
    const totalPaginas = paginaDe(total);
    const p = 1;
    const entradas = await listEpisodesByShow(seriesId, season, POR_PAGINA, (p - 1) * POR_PAGINA);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(`📺 *${show?.title ?? 'Série'}* — Temporada ${season}\n\n${lista(entradas)}\n\nPágina ${p}/${totalPaginas} — ${total} episódios`, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          ...botoesItens(entradas),
          ...linhaNavegar('shp', `${seriesId}:${season}`, p, totalPaginas),
          [{ text: '⬅️ Voltar à série', callback_data: `shw:${seriesId}` }],
        ],
      },
    });
  });

  bot.callbackQuery(/^shp:(\d+):(\d+):(\d+)$/, async (ctx) => {
    const seriesId = Number(ctx.match[1]);
    const season = Number(ctx.match[2]);
    const pagina = Number(ctx.match[3]);
    const show = await getShow(seriesId);
    const total = await countEpisodesByShow(seriesId, season);
    const totalPaginas = paginaDe(total);
    const p = Math.min(Math.max(1, pagina), totalPaginas);
    const entradas = await listEpisodesByShow(seriesId, season, POR_PAGINA, (p - 1) * POR_PAGINA);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(`📺 *${show?.title ?? 'Série'}* — Temporada ${season}\n\n${lista(entradas)}\n\nPágina ${p}/${totalPaginas} — ${total} episódios`, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          ...botoesItens(entradas),
          ...linhaNavegar('shp', `${seriesId}:${season}`, p, totalPaginas),
          [{ text: '⬅️ Voltar à série', callback_data: `shw:${seriesId}` }],
        ],
      },
    });
  });


  bot.catch((err) => {
    const msg = typeof err.error === 'string' ? err.error : (err.error as Error)?.message ?? 'erro desconhecido';
    logger.error({ err: msg }, 'erro no bot');
  });
  return bot;
}

export async function startBot(): Promise<void> {
  const bot = buildBot();
  // polling contra o Local Bot API Server
  await bot.api.deleteWebhook({ drop_pending_updates: true });
  try {
    await bot.api.setMyCommands([
      { command: 'start', description: 'Abrir menu' },
      { command: 'filmes', description: 'Filmes por gênero' },
      { command: 'series', description: 'Séries' },
      { command: 'buscar', description: 'Buscar título' },
    ]);
    await bot.api.setChatMenuButton({ menu_button: { type: 'commands' } });
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'não definiu comandos/menu do bot');
  }
  bot.start();
  logger.info('bot iniciado (polling via Local Bot API Server)');
}

export { q };