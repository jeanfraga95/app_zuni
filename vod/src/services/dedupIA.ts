/**
 * Deduplicação assistida por IA (Gemini).
 *
 * POR QUE EXISTE
 * O dedup do catálogo é por `content_key` (título normalizado + ano + tipo) e só
 * pega o MESMO título com a MESMA grafia. Na prática o mesmo filme entra duas
 * vezes com títulos diferentes:
 *   - "Moana [Cinema]"  ×  "Moana"
 *   - "Velozes Furiosos 2023"  ×  "Velozes Furiosos (2023)"
 *   - sinônimos/traduções/erros de digitação
 * Foi assim que a migração antiga (sem content_key) deixou filmes duplicados.
 *
 * COMO FUNCIONA (duas camadas)
 * 1. Pré-filtro LOCAL (barato, no Postgres via pg_trgm): para cada candidato
 *    achamos os títulos já existentes parecidos (`%`/similarity). Isso reduz o
 *    universo a poucos itens por candidato.
 * 2. A IA decide de fato: mandamos novos+candidatos ao Gemini e ele confirma
 *    quais são o MESMO conteúdo — tolerando ano/tags/grafia e, principalmente,
 *    REJEITANDO falsos positivos (ex.: "Moana 2" NÃO é "Moana").
 *
 * Só confirmamos `confianca` alta ou media. Sem chave do Gemini, em erro, ou sem
 * candidatos, devolvemos vazio: a IA é reforço, nunca bloqueia a importação.
 */
import { q } from '../db/client.ts';
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';
import { avaliarDuplicatas, type ItemCatalogo } from './gemini.ts';
import { limparTituloSerie, idiomaDoTitulo } from './dedup.ts';

/** Vídeo já existente no catálogo que se parece com um candidato. */
export interface ExistenteSimilar {
  id: number;
  slug: string;
  title: string;
  year: number | null;
  isSeries: boolean;
}

/** O que a IA reconheceu como já existente. */
export interface MatchIA {
  /** id do vídeo que já existe (reaproveitado, sem criar cópia). */
  id: number;
  /** título do vídeo existente (para relatar ao admin). */
  titulo: string;
  confianca: 'alta' | 'media' | 'baixa';
  motivo: string;
}

/** Item novo que se quer deduplicar. */
export interface ItemParaDedup {
  /** identificador único do item novo (usamos a fonte `tgchan:<usuario>:<id>`). */
  ref: string;
  /** título como aparece no catálogo (ex.: "Moana", "Breaking Bad S01E01"). */
  titulo: string;
  /** título normalizado — alimenta o pré-filtro local. */
  tituloNormalizado: string;
  ano: number | null;
  tipo: 'filme' | 'serie';
  /**
   * [28/10/2026] Idioma da versão ('dub'/'leg'). DUBLADO ≠ LEGENDADO: a IA só
   * pode casar itens de MESMO idioma (o guard também existe no gemini.ts).
   */
  idioma?: 'dub' | 'leg';
  /** content_key canônico — quem já tem este conteúdo não precisa passar pela IA. */
  contentKey?: string;
}

/**
 * Descarta os itens que JÁ existem no catálogo pela via normal (mesma fonte
 * `source_hash` ou mesmo `content_key`). Nesses o dedup local já resolve; mandar
 * para a IA só criaria o risco de casar com uma LINHA duplicada de outra fonte
 * em vez da própria. Devolve só o que é REALMENTE novo.
 */
async function somenteInexistentes(itens: ItemParaDedup[]): Promise<ItemParaDedup[]> {
  if (!itens.length) return itens;
  const refs = itens.map((i) => i.ref);
  const keys = itens.map((i) => i.contentKey).filter((k): k is string => typeof k === 'string' && k.length > 0);
  const r = await q<{ source_hash: string | null; content_key: string | null }>(
    `SELECT source_hash, content_key FROM videos
      WHERE source_hash = ANY($1::text[]) OR content_key = ANY($2::text[])`,
    [refs, keys],
  );
  const comFonte = new Set(r.rows.map((x) => x.source_hash).filter((x): x is string => !!x));
  const comChave = new Set(r.rows.map((x) => x.content_key).filter((x): x is string => !!x));
  return itens.filter((i) => !comFonte.has(i.ref) && !(i.contentKey && comChave.has(i.contentKey)));
}

/** Quantos parecidos no máximo por candidato (mantém o prompt curto). */
const MAX_SIMILARES = 6;

/**
 * Vídeos já existentes (mesmo tipo) com título parecido. Usa o índice GIN
 * trigram (`%`) e igualdade exata; ignora o próprio item (`ref`).
 */
async function similares(kind: 'm' | 's', tituloNormalizado: string, ref: string): Promise<ExistenteSimilar[]> {
  const t = (tituloNormalizado ?? '').trim();
  if (t.length < 2) return [];
  const r = await q<ExistenteSimilar>(
    `SELECT id, slug, title, year, is_series AS "isSeries"
       FROM videos
      WHERE is_series = $1
        AND (title_normalized = $2 OR title_normalized % $2)
        AND source_url IS DISTINCT FROM $3
      ORDER BY (title_normalized = $2) DESC, similarity(title_normalized, $2) DESC, id
      LIMIT ${MAX_SIMILARES}`,
    [kind === 's', t, ref],
  );
  // `id` (bigint) e `year` chegam como string pelo driver — normaliza para número.
  return r.rows.map((x) => ({
    id: Number(x.id),
    slug: x.slug,
    title: x.title,
    year: x.year === null || x.year === undefined ? null : Number(x.year),
    isSeries: x.isSeries,
  }));
}

/**
 * Decide, com a IA, quais itens novos JÁ EXISTEM no catálogo. Devolve um mapa
 * `ref -> MatchIA` apenas para o que foi confirmado (confiança alta/media).
 */
export async function detectarDuplicados(
  kind: 'm' | 's',
  itens: ItemParaDedup[],
): Promise<Map<string, MatchIA>> {
  const out = new Map<string, MatchIA>();
  if (!itens.length || !config.geminiApiKey) return out;

  // Só o que é REALMENTE novo passa pela IA (o resto o dedup local resolve).
  itens = await somenteInexistentes(itens);
  if (!itens.length) return out;

  // Espelham os limites do gemini.ts: o prompt corta em 150 existentes, então
  // fechamos o lote ANTES disso — senão candidatos de itens seguintes ficariam
  // de fora e a sanidade os descartaria.
  const CAP_EXISTENTES = 150;
  const CAP_NOVOS = 30;

  const porNovo = new Map<string, ExistenteSimilar[]>();
  let loteNovos: ItemCatalogo[] = [];
  let loteExist = new Map<number, ExistenteSimilar>();
  let considerados = 0;

  const processarLote = async (): Promise<void> => {
    if (!loteNovos.length) return;
    const lista: ItemCatalogo[] = [...loteExist.values()].map((s) => ({
      chave: String(s.id),
      // [28/10/2026] Limpa o lixo do título existente e MARCA o idioma que o
      // próprio título lá diz ("... DUB"/"(Legendado)") — sem isto a IA casaria
      // uma versão dublada nova com a legenda antiga.
      titulo: limparTituloSerie(s.title).titulo || s.title,
      ano: s.year,
      tipo: s.isSeries ? 'serie' : 'filme',
      idioma: idiomaDoTitulo(s.title),
    }));
    const pares = await avaliarDuplicatas(loteNovos, lista);
    for (const p of pares) {
      if (p.confianca === 'baixa') continue;      // incerto: melhor não arriscar
      const id = Number(p.existente);
      const ex = loteExist.get(id);
      // Sanidade: o existente apontado precisa ser um dos candidatos DESTE item.
      if (!ex || !porNovo.get(p.novo)?.some((s) => s.id === id)) continue;
      out.set(p.novo, { id, titulo: ex.title, confianca: p.confianca, motivo: p.motivo });
    }
    loteNovos = [];
    loteExist = new Map();
  };

  // 1) Pré-filtro local (título parecido) + envio em lotes.
  for (const it of itens) {
    const sims = await similares(kind, it.tituloNormalizado, it.ref);
    if (!sims.length) continue;
    const novosNoLote = sims.filter((s) => !loteExist.has(s.id)).length;
    if (loteExist.size + novosNoLote > CAP_EXISTENTES || loteNovos.length >= CAP_NOVOS) {
      await processarLote();
    }
    loteNovos.push({ chave: it.ref, titulo: it.titulo, ano: it.ano, tipo: it.tipo, idioma: it.idioma });
    porNovo.set(it.ref, sims);
    for (const s of sims) loteExist.set(s.id, s);
    considerados++;
  }
  await processarLote();

  logger.info(
    { candidatos: itens.length, conferidos: considerados, duplicados: out.size },
    'dedup por IA concluída',
  );
  return out;
}
