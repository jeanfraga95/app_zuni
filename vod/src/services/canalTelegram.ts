/**
 * Importação de um CANAL/GRUPO do Telegram (link t.me) para o catálogo.
 *
 * POR QUE EXISTE
 * O usuário manda um link de canal (ex.: `t.me/Mazzaropi_filmes`) e quer que os
 * vídeos dele entrem no catálogo, com LINK FIXO, sem "quebrar" o arquivo. A Bot
 * API não lê histórico de canal — só a conta MTProto (mtproto/client.ts) enxerga
 * — e o arquivo de um canal não tem `file_id` válido para a Bot API, então não dá
 * para reutilizar o caminho `tgfile:` (que depende do getFile do bot).
 *
 * COM FUNCIONA (o "link fixo" e o "sem quebrar")
 * Cada vídeo vira uma linha em `videos` com a fonte `tgchan:<usuario>:<msgId>`.
 * O id da mensagem nunca muda, então essa referência é estável. O downloadWorker
 * resolve `tgchan:` via MTProto na hora, um por um (não estoura disco). Depois o
 * pipeline normal faz remux faststart + upload ao storage — SEM reencode (stream
 * copy), então o arquivo vai "como está"; arquivos <2GB viram UMA parte só.
 *
 * TIPO E CATEGORIA (perguntados pelo bot antes de importar)
 * - tipo 'm' (filme): título/ano do nome do arquivo.
 * - tipo 's' (série): detecta temporada/episódio do nome (S01E01) e cria a
 *   série/temporada/episódio automaticamente (upsertVideo).
 * - categoria: existente (slug), nova (nome informado) ou TMDB (gênero por
 *   título; série cai na categoria do canal, pois a busca TMDB é de filme).
 */
import { Api } from 'telegram';
import { criarCliente } from '../mtproto/client.ts';
import { baixarDocumentoParalelo } from './mtprotoDownload.ts';
import { comSessao, iterarComTimeout, sessaoMorta } from './mtprotoSaude.ts';
import { config } from '../config/config.ts';
import { upsertVideo, setVideoStatus } from '../db/repos.ts';
import { insertTelegramFile } from '../db/tgfiles.ts';
import { warmMtproto } from './mtprotoStream.ts';
import { q } from '../db/client.ts';
import { normalizeTitleForIdentity, detectSeries, extractYear, dedupKeyOf, contentKeyHash, type VideoIdentity } from './dedup.ts';
import { generosTmdb, infoSerieTmdb } from './tmdb.ts';
import { detectarDuplicados, type MatchIA } from './dedupIA.ts';
import { limparTituloSerie, tituloComIdioma, idiomaDoTitulo, sufixoIdioma, normSerieComIdioma } from './dedup.ts';
import { extrairTitulos, categoriasPorSerie } from './gemini.ts';
import { enqueue, trackJob } from '../queue/queues.ts';
import { logger } from '../logger.ts';

/** Sufixos que assumimos ser vídeo mesmo sem atributo de vídeo (AVI/MKV antigos). */
const EXT_VIDEO = /\.(mp4|mkv|avi|mov|wmv|flv|m4v|webm|ts|mpg|mpeg)$/i;

/** Palavras que não dizem nada sobre o canal e são descartadas do slug. */
const GENERICO = /^(filmes?|series?|canais?|canal|channel|channels|tv|vod|movies?|videos?|plus|hd|4k)$/i;

export type CategoriaCanal =
  | { modo: 'existente'; slug: string; nome: string }
  | { modo: 'nova'; nome: string }
  | { modo: 'tmdb' }
  /** [28/10/2026] A IA casa cada série do canal com uma categoria EXISTENTE. */
  | { modo: 'serie_ia' };

export interface OpcoesImportCanal {
  kind: 'm' | 's';
  categoria: CategoriaCanal;
  limite?: number;
  /**
   * [28/10/2026] Mapa vídeo(pronteado pela análise prévia): ref -> série da IA.
   * O canal tem VÁRIAS séries e o código de episódio nem sempre está no nome do
   * arquivo — a IA segmenta (qual série, temporada, episódio) e o import usa
   * esse mapa na hora de montar a identidade de cada vídeo.
   */
  mapaIA?: Map<string, { serie: string; temporada: number; episodio: number; idioma?: 'dub' | 'leg' }>;
}

/** Série da análise IA do canal: título + quantos episódios por temporada. */
export interface SerieIA {
  titulo: string;
  total: number;
  /** temporada (0 = especial/sem) -> quantidade de episódios. */
  temporadas: Record<number, number>;
}

export interface ResumoCanal {
  usuario: string;
  titulo: string;
  lidos: number;
  novos: number;
  duplicados: number;
  /** Duplicatas que estavam presas (PENDING) e foram trocadas para a fonte do canal. */
  retomados: number;
  pulados: number;
  semEpisodio: number;
  categorias: string[];
  /** Quantos itens foram para cada categoria (nome -> quantidade). */
  contagem: Record<string, number>;
  /** Duplicatas reconhecidas pela IA (Gemini) com título diferente do existente. */
  iaDuplicados: { titulo: string; existente: string; confianca: string; motivo: string }[];
}

export interface AnaliseCanal {
  usuario: string;
  titulo: string;
  total: number;
  mensagens: number;
  amostra: string[];
  /**
   * [28/10/2026] Tudo que foi lido (ref/nome/descrição), para o bot segmentar
   * as séries com a IA SEM reler o canal de novo (o import relerá na hora de
   * gravar; o usuário não deve esperar duas leituras no WhatsApp da decisão).
   */
  itens: { ref: string; bruto: string; arquivo: string; descricao: string }[];
}

/**
 * Agrupa os vídeos lidos do canal em séries, para mostrar ao usuário O QUE o
 * canal tem antes de importar. Usa o mapa da IA quando disponível; sem IA
 * cai na detecção clássica (SxxExx no nome), e o que não casa entra como
 * "sem código" — nada é descartado da contagem.
 */
export function agruparSeriesIA(
  itens: { ref: string; bruto: string }[],
  mapa?: Map<string, { serie: string; temporada: number; episodio: number; idioma?: 'dub' | 'leg' }>,
): SerieIA[] {
  const porTitulo = new Map<string, SerieIA>();
  const toca = (tituloBase: string, temporada: number, idioma?: 'dub' | 'leg'): void => {
    // [28/10/2026] A CHAVE é série + idioma: DUB e LEG são séries diferentes.
    const chave = `${tituloBase.replace(/\s+/g, ' ').trim().toLowerCase()}|${idioma ?? 'x'}`;
    if (!tituloBase) return;
    const titulo = tituloComIdioma(tituloBase, idioma);
    let s = porTitulo.get(chave);
    if (!s) {
      s = { titulo, total: 0, temporadas: {} };
      porTitulo.set(chave, s);
    }
    s.total++;
    s.temporadas[temporada] = (s.temporadas[temporada] ?? 0) + 1;
  };
  for (const it of itens) {
    const m = mapa?.get(it.ref);
    if (m) {
      const limpo = limparTituloSerie(m.serie).titulo || m.serie;
      toca(limpo, m.temporada, m.idioma ?? idiomaDoTitulo(it.bruto));
      continue;
    }
    const det = detectSeries(it.bruto);
    if (det) { toca(limparTituloSerie(det.baseTitle).titulo || det.baseTitle, det.season, idiomaDoTitulo(it.bruto)); continue; }
    // Sem SxxExx e sem IA: agrupa pelo título normalizado (contagem honesta).
    const id = limparTituloSerie(it.bruto);
    if (id.titulo) toca(id.titulo, 0, id.idioma);
  }
  return [...porTitulo.values()].sort((a, b) => b.total - a.total || a.titulo.localeCompare(b.titulo));
}

/**
 * Extrai o usuário do canal de um link do Telegram. Aceita `t.me/x`,
 * `t.me/s/x`, `t.me/x/66` (post específico), `telegram.me/x` e
 * `tg://resolve?domain=x`. Link de convite (`t.me/+...`) não tem usuário
 * público e devolve null.
 */
export function extrairCanalDoLink(link: string): { usuario: string; mensagemId: number | null } | null {
  const limpo = decodeURIComponent(link.trim());

  const proto = limpo.match(/tg:\/\/resolve\?[^#\s]*domain=([A-Za-z0-9_]{3,})/i);
  if (proto) return { usuario: proto[1], mensagemId: null };

  const m = limpo.match(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(?:s\/)?([A-Za-z0-9_]{3,})\/?(\d+)?/i);
  if (!m) return null;
  return { usuario: m[1], mensagemId: m[2] ? Number(m[2]) : null };
}

/**
 * Slug derivado do título do canal ("Mazzaropi filmes" → `mazzaropi`), usada
 * como categoria de fallback quando o usuário manda seguir o canal.
 */
export function slugCanal(titulo: string): string {
  const partes = titulo
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((p) => p && !GENERICO.test(p));
  const slug = partes.join('_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return slug || 'canal';
}

/** Slug simples de um nome ESCrito pelo usuário (mantém palavras genéricas). */
export function slugSimples(nome: string): string {
  const slug = nome
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_').replace(/^_|_$/g, '');
  return slug || 'categoria';
}

function primeiraLinha(t: string): string {
  return t.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
}

/**
 * Nomes de arquivo de canal usam ponto como separador de palavra
 * ("Mazzaropi - Uma.Pistola.para.Djeca.avi"). Limpa a extensão e, quando há
 * vários pontos, troca ponto por espaço — o título fica legível no catálogo.
 */
function limparNomeArquivo(nome: string): string {
  let s = nome.replace(/\.[a-z0-9]{2,4}$/i, '');          // remove extensão
  if ((s.match(/\./g) ?? []).length >= 2) s = s.replace(/\./g, ' ');
  return s.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/** O documento do arquivo (vídeo) da mensagem, se houver. */
function docVideo(msg: Api.Message): Api.Document | null {
  const media = msg.media;
  if (!media || media.className !== 'MessageMediaDocument') return null;
  const doc = (media as Api.MessageMediaDocument).document as Api.Document | undefined;
  if (!doc || !('attributes' in doc)) return null;
  const ehVideo = doc.attributes.some(
    (a) => a instanceof Api.DocumentAttributeVideo || a instanceof Api.DocumentAttributeAnimated,
  );
  const nome = nomeDoArquivo(doc);
  return ehVideo || EXT_VIDEO.test(nome) ? doc : null;
}

function nomeDoArquivo(doc: Api.Document): string {
  const attr = doc.attributes.find((a) => a instanceof Api.DocumentAttributeFilename);
  return attr ? (attr as Api.DocumentAttributeFilename).fileName : '';
}

/** Nome bruto de um vídeo da mensagem (arquivo limpo, senão a legenda). */
function brutoDaMsg(msg: Api.Message): string | null {
  const doc = docVideo(msg);
  if (!doc) return null;
  const nome = nomeDoArquivo(doc);
  return (nome ? limparNomeArquivo(nome) : '') || primeiraLinha(msg.message ?? '');
}

/**
 * Garante a categoria (slug,kind) e liga o vídeo. Se a categoria já existe, o
 * nome dela é PRESERVADO (não é sobrescrito pelo slug) — importante no modo
 * TMDB, onde os slugs de gênero já têm nome bonito no catálogo.
 */
async function garantirCategoria(videoId: number, kind: 'm' | 's', slug: string, nome: string): Promise<void> {
  if (!slug) return;
  await q(
    `INSERT INTO categories (slug, name, kind) VALUES ($1, $2, $3) ON CONFLICT (slug, kind) DO NOTHING`,
    [slug, nome, kind],
  );
  const r = await q<{ id: number }>('SELECT id FROM categories WHERE slug = $1 AND kind = $2', [slug, kind]);
  const cid = r.rows[0]?.id;
  if (cid) {
    await q(`INSERT INTO video_categories (video_id, category_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [videoId, cid]);
  }
}

function addCat(resumo: ResumoCanal, nome: string): void {
  if (!nome) return;
  if (!resumo.categorias.includes(nome)) resumo.categorias.push(nome);
  resumo.contagem[nome] = (resumo.contagem[nome] ?? 0) + 1;
}

/** Normaliza nome/slug de categoria ("Ficção Científica" -> "ficcao cientifica"). */
const normCat = (s: string): string =>
  s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Sinônimos gênero(TMDB) -> como a categoria costuma se chamar no catálogo.
 * Chaves e valores já normalizados. A ORDEM importa: o 1º que casar vence.
 */
const ALIAS_CATEGORIA: Record<string, string[]> = {
  'ficcao cientifica': ['ficcao cientifica', 'ficcao'],
  'ficcao cientifica fantasia': ['ficcao cientifica', 'fantasia'],
  'acao aventura': ['acao', 'aventura'],
  'guerra politica': ['guerra'],
  'cinema tv': ['cinema tv', 'tv movie'],
  'historia': ['historico', 'historia'],
  'musica': ['musical', 'musica'],
  'misterio': ['misterio', 'suspense'],
  'infantil': ['infantil', 'familia', 'animacao'],
};

export interface CatExistente {
  id: number;
  slug: string;
  name: string;
}

/** Cache (por import) das categorias já criadas, por tipo. */
export type CacheCategorias = Map<'m' | 's', CatExistente[]>;

async function carregarCategorias(kind: 'm' | 's', cache: CacheCategorias): Promise<CatExistente[]> {
  const guardado = cache.get(kind);
  if (guardado) return guardado;
  const r = await q<CatExistente>('SELECT id, slug, name FROM categories WHERE kind = $1 ORDER BY id', [kind]);
  const lista = r.rows.map((c) => ({ id: Number(c.id), slug: c.slug, name: c.name }));
  cache.set(kind, lista);
  return lista;
}

/**
 * Categoria JÁ CRIADA que corresponde ao gênero. Devolve null quando nenhuma
 * casa — aí o chamador cria a categoria do gênero (com o nome bonito).
 * Casa por nome normalizado, por slug e por sinônimos conhecidos.
 */
export async function casarCategoriaPorGenero(
  kind: 'm' | 's',
  generos: string[],
  cache: CacheCategorias,
): Promise<CatExistente | null> {
  const cats = await carregarCategorias(kind, cache);
  if (!cats.length) return null;
  const porNome = new Map(cats.map((c) => [normCat(c.name), c]));
  const porSlug = new Map(cats.map((c) => [normCat(c.slug), c]));

  for (const g of generos) {
    const v = normCat(g);
    for (const variante of [v, ...(ALIAS_CATEGORIA[v] ?? [])]) {
      const c = porNome.get(variante) ?? porSlug.get(variante);
      if (c) return c;
    }
  }
  // 2ª passada: contenção ("Ação & Aventura" contém "ação").
  for (const g of generos) {
    const v = normCat(g);
    if (v.length < 4) continue;
    const c = cats.find((x) => {
      const n = normCat(x.name);
      return n.length >= 3 && (n.includes(v) || v.includes(n));
    });
    if (c) return c;
  }
  return null;
}

/** Nomes dos gêneros (TMDB) de um título, filme ou série. Vazio se não casou. */
export async function generosDoTitulo(kind: 'm' | 's', bruto: string): Promise<string[]> {
  if (kind === 's') {
    const info = await infoSerieTmdb(bruto, extractYear(bruto));
    return info.casou ? info.generos : [];
  }
  const g = await generosTmdb(bruto);
  return g.casou ? g.nomes : [];
}

/** Categorias do vídeo conforme a escolha do usuário. */
async function atribuirCategorias(
  videoId: number,
  identity: VideoIdentity,
  bruto: string,
  opts: OpcoesImportCanal,
  canalTitulo: string,
  resumo: ResumoCanal,
  catsCache: CacheCategorias,
  /** [28/10/2026] Título da série da IA (modo serie_ia / mapaIA). */
  serieTitulo?: string,
  /** Série -> categoria existente casada pela IA (modo serie_ia). */
  mapaCatsIA?: Map<string, CatExistente>,
): Promise<void> {
  const kind = identity.kind;

  if (opts.categoria.modo === 'serie_ia') {
    // Cada série do canal entra na categoria EXISTENTE que a IA escolheu.
    // Sem casamento para a série: cai na categoria do canal (nada fica de fora).
    const cat = serieTitulo ? mapaCatsIA?.get(serieTitulo) : undefined;
    if (cat) {
      await garantirCategoria(videoId, kind, cat.slug, cat.name);
      addCat(resumo, cat.name);
      return;
    }
    // Sem casamento: usa "Outros" em vez de criar categoria com nome do canal.
    const slugOutros = 'outros';
    const nomeOutros = 'Outros';
    await garantirCategoria(videoId, kind, slugOutros, nomeOutros);
    addCat(resumo, nomeOutros);
    return;
  }

  if (opts.categoria.modo === 'existente') {
    await garantirCategoria(videoId, kind, opts.categoria.slug, opts.categoria.nome);
    addCat(resumo, opts.categoria.nome);
    return;
  }
  if (opts.categoria.modo === 'nova') {
    await garantirCategoria(videoId, kind, slugSimples(opts.categoria.nome), opts.categoria.nome);
    addCat(resumo, opts.categoria.nome);
    return;
  }

  // modo TMDB — cai numa categoria JÁ CRIADA quando há equivalente; só cria a do
  // gênero se nenhuma existir. Entra em UMA categoria só (a principal).
  const generos = await generosDoTitulo(kind, bruto);
  const existente = await casarCategoriaPorGenero(kind, generos, catsCache);
  if (existente) {
    await garantirCategoria(videoId, kind, existente.slug, existente.name);
    addCat(resumo, existente.name);
    return;
  }
  if (generos.length) {
    const nome = generos[0];
    await garantirCategoria(videoId, kind, slugSimples(nome), nome);
    addCat(resumo, nome);
    return;
  }
  // Sem casamento seguro (TMDB não achou o título): usa "Outros" em vez
  // de criar categoria com nome do canal.
  await garantirCategoria(videoId, kind, 'outros', 'Outros');
  addCat(resumo, 'Outros');
}

/**
 * Pré-analisa o canal SEM gravar nada: conta os vídeos e devolve uma amostra de
 * títulos, para o bot mostrar ao usuário antes de perguntar tipo/categoria.
 */
export async function analisarCanalTelegram(link: string, limite = 1000): Promise<AnaliseCanal> {
  const alvo = extrairCanalDoLink(link);
  if (!alvo) throw new Error('link de canal inválido. Use https://t.me/<canal> ou https://t.me/<canal>/<id>');

  const cliente = await comSessao('conectar ao Telegram', () => criarCliente(), 45_000);
  const ent = await comSessao(`abrir o canal @${alvo.usuario}`, () => cliente.getEntity(alvo.usuario));
  const titulo = ('title' in ent && ent.title) ? String(ent.title) : alvo.usuario;
  const ana: AnaliseCanal = { usuario: alvo.usuario, titulo, total: 0, mensagens: 0, amostra: [], itens: [] };

  if (alvo.mensagemId) {
    const msgId = alvo.mensagemId;
    const msgs = await comSessao(`ler a mensagem ${msgId}`, () =>
      cliente.getMessages(ent, { ids: msgId }));
    const msg = Array.isArray(msgs) ? msgs[0] : msgs;
    const bruto = msg ? brutoDaMsg(msg) : null;
    if (bruto) {
      ana.total = 1; ana.mensagens = 1; ana.amostra = [bruto];
      const doc = docVideo(msg);
      ana.itens.push({
        ref: `tgchan:${alvo.usuario}:${msgId}`, bruto,
        arquivo: doc ? limparNomeArquivo(nomeDoArquivo(doc)) : '',
        descricao: msg.message ?? '',
      });
    }
    return ana;
  }

  // `iterMessages` devolve um iterador assíncrono: sem teto de tempo por passo
  // ele fica pendurado para sempre quando a sessão morre (era o que segurava as
  // vagas do pipeline). Cada passo aqui tem timeout.
  for await (const msg of iterarComTimeout(
    cliente.iterMessages(ent, { limit: limite }) as unknown as AsyncIterable<Api.Message>,
    60_000,
    `lendo as mensagens de @${alvo.usuario}`,
  )) {
    ana.mensagens++;
    const bruto = brutoDaMsg(msg);
    if (!bruto) continue;
    ana.total++;
    if (ana.amostra.length < 8) ana.amostra.push(bruto);
    const doc = docVideo(msg);
    ana.itens.push({
      ref: `tgchan:${alvo.usuario}:${msg.id}`,
      bruto,
      arquivo: doc ? limparNomeArquivo(nomeDoArquivo(doc)) : '',
      descricao: msg.message ?? '',
    });
  }
  return ana;
}

/**
 * Varre o canal e registra os vídeos no catálogo conforme o tipo (filme/série) e
 * a categoria escolhidos pelo usuário. Cada vídeo recebe a fonte fixa
 * `tgchan:<usuario>:<msgId>` e entra na fila de download.
 */
export async function importarCanalTelegram(link: string, opts: OpcoesImportCanal): Promise<ResumoCanal> {
  const alvo = extrairCanalDoLink(link);
  if (!alvo) throw new Error('link de canal inválido. Use https://t.me/<canal> ou https://t.me/<canal>/<id>');

  const cliente = await comSessao('conectar ao Telegram', () => criarCliente(), 45_000);
  const resumo: ResumoCanal = {
    usuario: alvo.usuario, titulo: alvo.usuario,
    lidos: 0, novos: 0, duplicados: 0, retomados: 0, pulados: 0, semEpisodio: 0, categorias: [],
    contagem: {}, iaDuplicados: [],
  };
  // Cache das categorias por tipo (evita reconsultar a cada vídeo durante o import).
  const catsCache: CacheCategorias = new Map();

  try {
    const ent = await comSessao(`abrir o canal @${alvo.usuario}`, () => cliente.getEntity(alvo.usuario));
    if ('title' in ent && ent.title) resumo.titulo = String(ent.title);

    // Fase 1 — lê o canal inteiro e junta o nome cru de cada vídeo + o material
    // que a IA vai ler (nome do arquivo e descrição). NADA é gravado ainda.
    type Bruto = { ref: string; bruto: string; arquivo: string; descricao: string };
    const brutos: Bruto[] = [];

    const coletar = (msg: Api.Message): void => {
      resumo.lidos++;
      const bruto = brutoDaMsg(msg);
      if (!bruto) { resumo.pulados++; return; }
      const doc = docVideo(msg);
      brutos.push({
        ref: `tgchan:${alvo.usuario}:${msg.id}`,
        bruto,
        arquivo: doc ? limparNomeArquivo(nomeDoArquivo(doc)) : '',
        descricao: msg.message ?? '',
      });
    };

    if (alvo.mensagemId) {
      const msgId = alvo.mensagemId;
      const msgs = await comSessao(`ler a mensagem ${msgId}`, () =>
        cliente.getMessages(ent, { ids: msgId }));
      const msg = Array.isArray(msgs) ? msgs[0] : msgs;
      if (!msg) throw new Error(`mensagem ${msgId} não encontrada em @${alvo.usuario}`);
      coletar(msg);
    } else {
      // Iterador assíncrono com teto de tempo por passo + aborto se a sessão
      // morrer no meio (antes ficava pendurado e o import nunca terminava).
      for await (const msg of iterarComTimeout(
        cliente.iterMessages(ent, { limit: opts.limite ?? 5000 }) as AsyncIterable<Api.Message>,
        60_000,
        `lendo as mensagens de @${alvo.usuario}`,
      )) {
        const morta = sessaoMorta();
        if (morta) throw new Error(`sessão MTProto caiu durante o import (${morta})`);
        coletar(msg);
      }
    }

    // Fase 1b — modo TMDB: o nome do filme/série costuma estar na DESCRIÇÃO que
    // acompanha o vídeo (o nome do arquivo vem com site/qualidade). A IA lê os
    // dois e devolve o título limpo. Só no modo TMDB — nos outros o nome do
    // arquivo/legenda já basta.
    if (opts.categoria.modo === 'tmdb' && brutos.length) {
      try {
        const mapa = await extrairTitulos(
          brutos.map((b) => ({ chave: b.ref, arquivo: b.arquivo, descricao: b.descricao })),
        );
        let ajustados = 0;
        for (const b of brutos) {
          const t = mapa.get(b.ref);
          if (!t) continue;
          // Série PRECISA continuar identificável (SxxExx): se a IA "perdeu" o
          // código do episódio, mantemos o nome original.
          if (opts.kind === 's' && !detectSeries(t.titulo)) continue;
          b.bruto = t.ano && !extractYear(t.titulo) ? `${t.titulo} (${t.ano})` : t.titulo;
          ajustados++;
        }
        if (ajustados) logger.info({ ajustados, de: brutos.length }, 'título ajustado pela descrição (IA)');
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'extração de título pela IA falhou; usando o nome do arquivo');
      }
    }

    // Fase 1c — monta as identidades (ainda sem tocar no banco).
    type Candidato = { ref: string; identity: VideoIdentity; bruto: string };
    const candidatos: Candidato[] = [];
    for (const b of brutos) {
      let identity: VideoIdentity;
      if (opts.kind === 's') {
        // [28/10/2026] PRIORIDADE: o mapa da IA (segmentado antes do import).
        // O canal tem várias séries e o SxxExx nem sempre está no nome do
        // arquivo — a IA decide qual série/temporada/episódio é cada vídeo.
        // Sem mapa (ou item fora do mapa), cai na detecção clássica pelo nome.
        const mIA = opts.mapaIA?.get(b.ref);
        // Idioma: IA detectou? Senão, regex no bruto (DUB/DUBLADO/LEGENDADO/LEG).
        // DUBLADO e LEGENDADO da mesma obra são séries DIFERENTES: o sufixo
        // "(Dublado)"/"(Legendado)" entra na identidade e impede o dedup de
        // misturar as versões (foi o bug da IA unir a série DUB com a LEG).
        const limpo = mIA ? limparTituloSerie(mIA.serie) : { titulo: '', idioma: undefined as 'dub' | 'leg' | undefined };
        const base = (limpo.titulo || detectSeries(b.bruto)?.baseTitle || '').trim();
        const idioma = mIA?.idioma ?? limpo.idioma ?? idiomaDoTitulo(b.bruto);
        const s = { baseTitle: base, season: mIA?.temporada ?? detectSeries(b.bruto)?.season ?? -1, episode: mIA?.episodio ?? detectSeries(b.bruto)?.episode ?? -1 };
        if (!s.baseTitle || s.season < 0 || s.episode < 0) { resumo.semEpisodio++; continue; }  // série precisa de temporada/episódio
        identity = {
          title: `${s.baseTitle} S${String(s.season).padStart(2, '0')}E${String(s.episode).padStart(2, '0')}${sufixoIdioma(idioma) ? ` ${sufixoIdioma(idioma)}` : ''}`,
          // [29/10/2026] Chave COM token de idioma em texto corrido: "x dublado"
          // ≠ "x legendado" APÓS o normalizeTitle (o "(Dublado)" entre parênteses
          // seria descartado e as versões colidiriam no upsertVideo).
          titleNormalized: normSerieComIdioma(s.baseTitle, idioma),
          year: extractYear(b.bruto),
          isSeries: true,
          kind: 's',
          seriesKey: { season: s.season, episode: s.episode },
        };
      } else {
        const id = normalizeTitleForIdentity(b.bruto);
        if (!id.titleNormalized) { resumo.pulados++; continue; }
        identity = { ...id, isSeries: false, kind: 'm' };
      }
      candidatos.push({ ref: b.ref, identity, bruto: b.bruto });
    }

    // Fase 2 — a IA (Gemini) diz quais candidatos JÁ EXISTEM no catálogo mesmo
    // com o título escrito diferente ("Moana [Cinema]" × "Moana", ano/tags,
    // erros de digitação). É o que o dedup por título normalizado não pega.
    let iaDup = new Map<string, MatchIA>();
    try {
      iaDup = await detectarDuplicados(
        opts.kind,
        candidatos.map((c) => ({
          ref: c.ref,
          // [28/10/2026] Título LIMPO (sem @canal/720p/MP4) + idioma: a IA
          // compara "Série X (Dublado)" contra o acervo e não mistura versões.
          titulo: c.identity.title,
          tituloNormalizado: c.identity.titleNormalized,
          ano: c.identity.year,
          tipo: opts.kind === 's' ? ('serie' as const) : ('filme' as const),
          idioma: c.identity.isSeries
            ? idiomaDoTitulo(c.identity.title) ?? idiomaDoTitulo(c.identity.titleNormalized)
            : idiomaDoTitulo(c.identity.title),
          contentKey: contentKeyHash(dedupKeyOf(c.identity)),
        })),
      );
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'dedup por IA falhou; seguindo sem ela');
    }

    /** Tira um vídeo preso (PENDING) do limbo: aponta para a fonte do canal e re-enfileira. */
    const retomarFonte = async (videoId: number, ref: string): Promise<void> => {
      await q(
        `UPDATE videos
            SET source_url = $2, source_hash = $2, attempts = 0, error = NULL, updated_at = now()
          WHERE id = $1`,
        [videoId, ref],
      );
      await enqueue('DOWNLOAD', { videoId }, 1);  // prioridade do canal (frente da fila)
      await trackJob('DOWNLOAD', videoId);
      resumo.retomados++;
    };

    // [28/10/2026] Modo "categoria por série": a IA casa cada série do canal com
    // uma categoria JÁ EXISTENTE (uma chamada só, marcando no mapa). Série sem
    // casamento fica na categoria do canal no vídeo a vídeo.
    const mapaCatsIA = new Map<string, CatExistente>();
    if (opts.categoria.modo === 'serie_ia') {
      try {
        const titulos = [...new Set(
          [...(opts.mapaIA?.values() ?? [])]
            .map((v) => limparTituloSerie(v.serie).titulo || v.serie)
            .map((t) => t.trim())
            .filter(Boolean),
        )];
        const cats = await carregarCategorias('s', catsCache);
        const mapa = await categoriasPorSerie(titulos, cats);
        for (const [serie, slug] of mapa) {
          const c = cats.find((x) => x.slug === slug);
          if (c) mapaCatsIA.set(serie, c);
        }
        logger.info({ series: titulos.length, mapeadas: mapaCatsIA.size }, 'IA casou séries do canal com categorias existentes');
      } catch (e) {
        logger.warn({ err: (e as Error).message }, 'mapeamento IA de categorias por série falhou; usar a do canal');
      }
    }

    // Fase 3 — grava: reaproveita o que a IA reconheceu (sem criar cópia) e cria o resto.
    for (const c of candidatos) {
      const igual = iaDup.get(c.ref);
      if (igual) {
        // Já existe no catálogo (com outro título/fonte). NÃO cria linha nova:
        // liga a categoria pedida ao vídeo existente e, se ele estava preso, dá a
        // fonte do canal — a categoria fica completa e SEM duplicidade.
        await atribuirCategorias(igual.id, c.identity, c.bruto, opts, resumo.titulo, resumo, catsCache, opts.mapaIA?.get(c.ref)?.serie && (limparTituloSerie(opts.mapaIA.get(c.ref)!.serie).titulo || opts.mapaIA.get(c.ref)!.serie), mapaCatsIA);
        const st = await q<{ status: string }>('SELECT status FROM videos WHERE id = $1', [igual.id]);
        if (st.rows[0]?.status === 'PENDING') await retomarFonte(igual.id, c.ref);
        resumo.duplicados++;
        resumo.iaDuplicados.push({
          titulo: c.bruto, existente: igual.titulo, confianca: igual.confianca, motivo: igual.motivo,
        });
        continue;
      }

      const { video, isNew } = await upsertVideo(c.identity, { sourceUrl: c.ref, sourceHash: c.ref });
      if (isNew) resumo.novos++; else resumo.duplicados++;

      const serieIA = (() => { const m = opts.mapaIA?.get(c.ref); if (!m) return undefined; return limparTituloSerie(m.serie).titulo || m.serie; })();
      await atribuirCategorias(video.id, c.identity, c.bruto, opts, resumo.titulo, resumo, catsCache, serieIA, mapaCatsIA);

      if (isNew) {
        // Forward direto para storage (sem download/upload). Se falhar, cai no pipeline normal.
        let forwarded = false;
        try {
          const msgId = Number(c.ref.split(':')[2]);
          const fwd = await encaminharDoCanal(alvo.usuario, msgId);
          if (fwd.size > 0) {
            await insertTelegramFile({
              videoId: video.id,
              partNo: 0,
              chatId: config.storageChat,
              messageId: fwd.messageId,
              fileId: '',
              fileUniqueId: '',
              sizeBytes: fwd.size,
              offsetInVideo: 0,
              isLast: true,
            });
            await warmMtproto(config.storageChat, fwd.messageId, fwd.size).catch(() => undefined);
            await setVideoStatus(video.id, 'COMPLETED');
            forwarded = true;
            resumo.novos++;
          }
        } catch (e) {
          logger.warn({ err: (e as Error).message, videoId: video.id }, 'forward direto falhou; usando pipeline normal');
        }
        if (!forwarded) {
          await enqueue('DOWNLOAD', { videoId: video.id }, 1);
          await trackJob('DOWNLOAD', video.id);
        }
      } else if (video.status === 'PENDING') {
        // Já existe no catálogo (dedup por conteúdo) mas NUNCA foi baixado —
        // típico de entrada antiga de lista M3U com fonte HTTP instável/morta.
        // O canal é fonte fixa e confiável; sem trocar a origem e re-enfileirar,
        // o filme fica PENDING para sempre e nunca aparece no players. (Foi o que
        // deixou 5 filmes do Mazzaropi de fora.) FAILED já é tratado no upsertVideo.
        await retomarFonte(video.id, c.ref);
      }
    }
  } finally {
    // Client compartilhado (singleton): mantém a conexão viva. Desconectar aqui
    // faz o loop de updates do gramJS repetir TIMEOUT e custa um login novo.
  }

  logger.info({ ...resumo }, 'canal do telegram importado');
  return resumo;
}

/**
 * Baixa o arquivo de uma mensagem do canal para o disco (usado pelo
 * downloadWorker no momento do download — um arquivo por vez, sem lotear disco).
 * Devolve o tamanho em bytes.
 */
export async function baixarDoCanal(usuario: string, mensagemId: number, destino: string): Promise<number> {
  const cliente = await comSessao('conectar ao Telegram', () => criarCliente(), 45_000);
  // Client compartilhado (singleton): mantém a conexão viva. Desconectar aqui
  // faz o loop de updates do gramJS repetir TIMEOUT e custa um login novo.
  const ent = await comSessao(`abrir o canal @${usuario}`, () => cliente.getEntity(usuario));
  const carregar = async (): Promise<Api.Message | undefined> => {
    const msgs = (await comSessao(`recarregar a mensagem ${mensagemId}`, () =>
      cliente.getMessages(ent, { ids: mensagemId }))) as unknown as Api.Message[];
    return Array.isArray(msgs) ? msgs[0] : (msgs as unknown as Api.Message);
  };
  const msg = await carregar();
  if (!msg?.media) throw new Error(`mensagem ${mensagemId} de ${usuario} não tem mais mídia`);
  // Download em blocos paralelos: o downloadMedia do gramJS é sequencial e fica
  // preso no RTT do DC (~1,2 MB/s). Aqui o mesmo caminho entrega ~13 MB/s.
  return baixarDocumentoParalelo(cliente, msg, destino, { recarregar: carregar });
}

/** Número a partir de um Integer do gramJS (que é `{ value: bigint }`). */
function num(v: unknown): number {
  if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
    return Number((v as { value: unknown }).value);
  }
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export interface MensagemEncaminhada {
  /** id da mensagem NO chat de storage (não no canal de origem). */
  messageId: number;
  size: number;
  fileName: string;
  mime: string;
}

/**
 * Encaminha a mensagem do canal para o chat de storage — SEM baixar nada.
 *
 * Por que encaminhar e não baixar/reenviar: o arquivo JÁ está nos servidores do
 * Telegram. Baixar para a VPS e reenviar move os mesmos bytes duas vezes (e
 * ocupa o disco). O forward é uma cópia server-side instantânea; o vídeo passa a
 * ser servido direto do DC pelo MTProto (chat_id + message_id gravados em
 * `telegram_files`), que é como o streamer já lê as partes.
 *
 * Devolve o id da mensagem nova no storage e o tamanho do arquivo.
 */
export async function encaminharDoCanal(usuario: string, mensagemId: number): Promise<MensagemEncaminhada> {
  const cliente = await comSessao('conectar ao Telegram', () => criarCliente(), 45_000);
  const origem = await comSessao(`abrir o canal @${usuario}`, () => cliente.getEntity(usuario));

  // Última mensagem do storage ANTES: serve de baliza para achar a nova caso o
  // retorno do forward não traga o id (o gramJS muda o formato entre versões).
  const antes = (await comSessao('ler o fim do chat de storage', () =>
    cliente.getMessages(config.storageChat, { limit: 1 }))) as unknown as Api.Message[];
  const idAntes = num(antes?.[0]?.id);

  for (let tentativa = 1; tentativa <= 5; tentativa++) {
    try {
      const res = (await comSessao(`encaminhar a mensagem ${mensagemId}`, () =>
        cliente.forwardMessages(config.storageChat, {
          messages: [mensagemId],
          fromPeer: origem,
        }))) as unknown;

      // 1) Caminho normal: o retorno é um Updates com a mensagem nova.
      let novoId = 0;
      let novoDoc: Api.Document | null = null;
      const ups = (res as { updates?: unknown[] })?.updates ?? [];
      for (const u of ups) {
        const msg = (u as { message?: Api.Message })?.message;
        if (msg?.id) { novoId = num(msg.id); novoDoc = docVideo(msg); break; }
      }

      // 2) Fallback: procura no storage a mensagem ENCAMINHADA (fwdFrom) com id
      //    maior que a baliza. Os bots não geram fwdFrom, então não há confusão
      //    com as partes que sobem em paralelo.
      if (!novoId) {
        for (let busca = 0; busca < 6 && !novoId; busca++) {
          const depois = (await comSessao('procurar a mensagem encaminhada', () =>
            cliente.getMessages(config.storageChat, { limit: 15 }))) as unknown as Api.Message[];
          const nova = depois
            .filter((m) => num(m.id) > idAntes && m.fwdFrom)
            .sort((a, b) => num(a.id) - num(b.id))[0];
          if (nova) { novoId = num(nova.id); novoDoc = docVideo(nova); }
          else await new Promise((r) => setTimeout(r, 800));
        }
      }
      if (!novoId) throw new Error('forward feito mas não achei a mensagem no storage');

      if (!novoDoc) {
        const msgs = (await comSessao(`ler a mensagem ${novoId} do storage`, () =>
          cliente.getMessages(config.storageChat, { ids: novoId }))) as unknown;
        novoDoc = docVideo((Array.isArray(msgs) ? msgs[0] : msgs) as Api.Message);
      }
      return {
        messageId: novoId,
        size: num(novoDoc?.size),
        fileName: novoDoc ? nomeDoArquivo(novoDoc) : '',
        mime: novoDoc?.mimeType ?? '',
      };
    } catch (e) {
      // Flood control do Telegram: espera o tempo pedido e repete (o backoff da
      // fila — 10/20/40 s — não cobre um FLOOD_WAIT de 60 s+).
      const seg = num((e as { seconds?: unknown }).seconds);
      if (seg > 0 && tentativa <= 5) {
        logger.warn({ usuario, mensagemId, segundos: seg, tentativa }, 'flood control no forward; aguardando');
        await new Promise((r) => setTimeout(r, (seg + 2) * 1000));
        continue;
      }
      throw e;
    }
  }
  throw new Error(`não consegui encaminhar a mensagem ${mensagemId} de ${usuario}`);
}
