/**
 * Gemini (Google AI Studio) — resolvedor de consultas de busca.
 *
 * O buscador do bot faz `title_normalized LIKE '%termo%'`. Uma consulta como
 * "temporada 2 de breaking bad" ou "o cortiniano" (erro de digitação) não bate
 * em nada e o bot respondia "Nada encontrado". Aqui a IA lê a consulta JUNTO de
 * uma lista de títulos reais do catálogo e devolve o ÍNDICE do título certo +
 * temporada/episódio — ela decide com base no acervo real, não chuta.
 *
 * O título não é devolvido pela IA (para não corromper a grafia): devolvemos só
 * o índice e o chamador pega o título exato do array de candidatos.
 *
 * Sem chave (GEMINI_API_KEY) ou em erro, devolve null: a IA é um aprimoramento,
 * nunca um bloqueio — o bot cai no caminho antigo (busca direta).
 */
import { config } from '../config/config.ts';
import { logger } from '../logger.ts';

const MODELOS = (process.env.GEMINI_MODEL ?? 'gemini-3.1-flash-lite,gemini-flash-lite-latest')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Chama o Gemini e devolve o texto corrido (ou null em erro/sem chave).
 *  Tenta os modelos em ordem: alguns ficam 404/503 conforme o dia.
 *  Exportado para o reparo automático (reparoIA.ts) reusar o mesmo caminho. */
export async function chamar(prompt: string, sistema?: string): Promise<string | null> {
  const key = config.geminiApiKey;
  if (!key) return null;
  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  };
  if (sistema) body.systemInstruction = { parts: [{ text: sistema }] };
  for (const modelo of MODELOS) {
    // No rate limit (429, cota grátis ~15/min) vale a pena esperar e tentar de
    // novo; em outro erro seguimos para o próximo modelo.
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      try {
        const r = await fetch(`${BASE}/${modelo}:generateContent?key=${key}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12000),
        });
        if (r.ok) {
          const j = (await r.json()) as {
            candidates?: { content?: { parts?: { text?: string }[] } }[];
          };
          const partes = j?.candidates?.[0]?.content?.parts ?? [];
          const texto = partes.map((p) => p.text ?? '').join('').trim();
          if (texto) return texto;
        } else {
          logger.warn({ status: r.status, modelo }, 'gemini devolveu erro');
          if (r.status !== 429) break;
        }
      } catch (e) {
        logger.warn({ err: (e as Error).message, modelo }, 'falha ao chamar gemini');
        break;
      }
      await new Promise((res) => setTimeout(res, 6000));
    }
  }
  return null;
}

export interface Candidato {
  title: string;
  tipo: 'serie' | 'video';
}

export interface Resolucao {
  candidato: Candidato;
  temporada: number | null;
  episodio: number | null;
}

/** Só aceita inteiro positivo — o resto vira null (ex.: "2ª" já vem como 2). */
function inteiroPositivo(n: unknown): number | null {
  const v = Number(n);
  return Number.isInteger(v) && v > 0 ? v : null;
}

/** Remove o código de episódio ("A Baía S01E01" → "A Baía") só p/ mostrar à IA.
 *  O candidato segue com o título cru; só a leitura muda, p/ a IA não se
 *  confundir pedindo "temporada 2" e vendo candidatos "S01E01"/"S03E03". */
const semCodigoEp = (t: string): string => t.replace(/\s*S\d{1,2}\s*E\d{1,3}\b/i, '').trim() || t;

/**
 * A IA escolhe, entre `candidatos` (títulos REAIS do catálogo), o que melhor
 * corresponde a `consulta`, e extrai temporada/episódio quando houver.
 *
 * Devolve `null` se nada casar (índice nulo/fora do intervalo) ou se a IA
 * falhar — aí o chamador mantém o "Nada encontrado" de sempre.
 */
export async function resolverConsulta(
  consulta: string,
  candidatos: Candidato[],
): Promise<Resolucao | null> {
  if (!candidatos.length) return null;
  const lista = candidatos.map((c, i) => `${i + 1}. [${c.tipo}] ${semCodigoEp(c.title)}`).join('\n');
  const prompt =
    `Consulta do usuário: "${consulta}"\n\n` +
    `Títulos que existem no catálogo:\n${lista}\n\n` +
    `Escolha o NÚMERO do título que melhor corresponde à consulta. Ignore códigos ` +
    `como "S01E01" (são só o arquivo de origem) — o título real é a parte antes ` +
    `deles. Considere erros de digitação, sinônimos, acentos e ano. Se a consulta ` +
    `indicar série, filme, temporada ("temporada 2", "2ª temp", "s02") ou episódio, ` +
    `extraia esses números. Se NENHUM título corresponder, responda {"indice":null}.\n\n` +
    `Responda APENAS com JSON, sem markdown, no formato:\n` +
    `{"indice": <inteiro do título ou null>, "temporada": <inteiro ou null>, "episodio": <inteiro ou null>}`;

  const txt = await chamar(
    prompt,
    'Você casa consultas de busca com títulos de um catálogo de vídeos. Seja preciso e responda só JSON, sem comentários.',
  );
  if (!txt) return null;

  let j: Record<string, unknown>;
  try {
    j = JSON.parse(txt.replace(/^```(?:json)?|```$/gm, '').trim()) as Record<string, unknown>;
  } catch {
    logger.warn({ resposta: txt.slice(0, 200) }, 'gemini respondeu JSON inválido');
    return null;
  }

  const indice = inteiroPositivo(j.indice);
  if (indice === null || indice > candidatos.length) return null;
  return {
    candidato: candidatos[indice - 1],
    temporada: inteiroPositivo(j.temporada),
    episodio: inteiroPositivo(j.episodio),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Deduplicação semântica (usada na importação de canal e na manutenção)
// ─────────────────────────────────────────────────────────────────────────────

export interface ItemCatalogo {
  /** identificador devolvido no resultado (slug, id, ou índice) */
  chave: string;
  titulo: string;
  ano?: number | null;
  tipo?: 'filme' | 'serie';
  /**
   * [28/10/2026] Áudio da versão: 'dub' (dublado) ou 'leg' (legendado).
   * DUBLADO e LEGENDADO da mesma obra são conteúdo DIFERENTE — a IA nunca
   * pode unir os dois no dedup (foi o motivo de episódios DUB sumirem dentro
   * de uma série LEG que já existia).
   */
  idioma?: 'dub' | 'leg';
}

export interface ParDuplicado {
  /** chave do item NOVO (de `novos`) que já existe */
  novo: string;
  /** chave do item EXISTENTE (de `existentes`) com o qual ele bate */
  existente: string;
  confianca: 'alta' | 'media' | 'baixa';
  motivo: string;
}

/** Quantos itens mandamos por chamada: mantém o prompt curto e barato. */
const DUP_LOTE_NOVOS = 30;
const DUP_MAX_EXISTENTES = 150;

/** Aceita "N3", "3", 3 — devolve o número ou null. */
function indiceDe(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  const m = String(v ?? '').match(/-?\d+/);
  return m ? Number(m[0]) : null;
}

/**
 * A IA diz quais itens de `novos` JÁ EXISTEM em `existentes` (mesmo conteúdo com
 * título diferente: tradução, "[Cinema]", "4K", ano, erro de digitação,
 * pontuação). É o que o dedup por título normalizado NÃO pega.
 *
 * Devolve os pares encontrados. Em erro, sem chave ou JSON inválido, devolve []:
 * a IA é um reforço — nunca bloqueia a importação.
 */
export async function avaliarDuplicatas(
  novos: ItemCatalogo[],
  existentes: ItemCatalogo[],
): Promise<ParDuplicado[]> {
  if (!novos.length || !existentes.length) return [];
  /** Rótulo de idioma exibido no prompt ( '', 'dublado', 'legendado' ). */
  const rotulo = (i?: 'dub' | 'leg'): string => (i === 'dub' ? ' [dublado]' : i === 'leg' ? ' [legendado]' : '');
  const exist = existentes.slice(0, DUP_MAX_EXISTENTES);
  const listaExist = exist
    .map((e, i) => `E${i + 1}. ${e.titulo}${e.ano ? ` (${e.ano})` : ''}${e.tipo ? ` [${e.tipo}]` : ''}${rotulo(e.idioma)}`)
    .join('\n');

  const achados: ParDuplicado[] = [];
  for (let ini = 0; ini < novos.length; ini += DUP_LOTE_NOVOS) {
    const lote = novos.slice(ini, ini + DUP_LOTE_NOVOS);
    const listaNovos = lote
      .map((n, i) => `N${i + 1}. ${n.titulo}${n.ano ? ` (${n.ano})` : ''}${n.tipo ? ` [${n.tipo}]` : ''}${rotulo(n.idioma)}`)
      .join('\n');
    const prompt =
      `Você compara títulos de filmes e séries para evitar duplicidade num catálogo.\n\n` +
      `JÁ EXISTEM no catálogo:\n${listaExist}\n\n` +
      `CANDIDATOS NOVOS:\n${listaNovos}\n\n` +
      `Para CADA candidato novo, diga se ele é o MESMO CONTEÚDO de algum item que já ` +
      `existe. Considere: tradução do título, subtítulos entre colchetes/parênteses ` +
      `("Cinema", "4K"), ano, artigos (O/A/Um), pontuação, acentos e erros de digitação. ` +
      `Nomes de série e filme vêm SUJOS: lixo como "@canal", "720p", "1080p", "MP4", ` +
      `"WEB-DL", "DUB", "BaixarSeries" etc. DEVE ser ignorado na comparação — exceto ` +
      `DUB/Dublado e LEG/Legendado, que indicam o idioma (veja a regra abaixo).\n` +
      `REGRAS DE IDIOMA (obrigatórias):\n` +
      `• Versão DUBLADA e versão LEGENDADA da mesma obra são CONTEÚDO DIFERENTE — ` +
      `nunca marque "X [dublado]" como duplicado de "X [legendado]" (ou de item sem ` +
      `idioma marcado, a menos que o título do existente diga "Dublado").\n\n` +
      `NÃO marque como duplicidade apenas por gênero ou tema parecidos, nem remakes ` +
      `legítimos com anos diferentes (ex.: "A Origem" 2010 ≠ "A Origem" 2024). Séries: ` +
      `só considere o mesmo conteúdo se for a mesma série e o MESMO IDIOMA ` +
      `(temporada/episódio podem constar no título). Se o candidato NÃO existir, não o cite.\n\n` +
      `Responda APENAS com JSON, sem markdown:\n` +
      `{"duplicados":[{"novo":"N1","existente":"E2","confianca":"alta","motivo":"curto"}]}` +
      `\nUse "confianca" = alta (mesmo filme, certeza), media (provável) ou baixa (incerto).`;

    const txt = await chamar(
      prompt,
      'Você é um curador de catálogo de vídeos. Só marca duplicidade quando é o mesmo conteúdo; na dúvida, use confianca baixa. Responda só JSON.',
    );
    if (!txt) continue;

    let j: unknown;
    try {
      j = JSON.parse(txt.replace(/^```(?:json)?|```$/gm, '').trim());
    } catch {
      logger.warn({ resposta: txt.slice(0, 200) }, 'gemini devolveu JSON inválido na dedup');
      continue;
    }
    // O modelo às vezes devolve o array direto em vez de {"duplicados":[...]}.
    const bruto = Array.isArray(j)
      ? j
      : (j as { duplicados?: unknown } | null)?.duplicados;
    const arr = Array.isArray(bruto) ? (bruto as Record<string, unknown>[]) : [];
    for (const d of arr) {
      const iNovo = indiceDe(d.novo);
      const iExist = indiceDe(d.existente);
      if (iNovo === null || iNovo < 1 || iNovo > lote.length) continue;
      if (iExist === null || iExist < 1 || iExist > exist.length) continue;
      const novo = lote[iNovo - 1];
      const ext = exist[iExist - 1];
      // [28/10/2026] Barreira dura DUB × LEG: se os dois têm idioma conhecido e
      // diferente, NÃO é duplicado — nem se a IA insistir. (Prompt já proíbe,
      // mas o código não confere chance de alucinação.)
      if (novo.idioma && ext.idioma && novo.idioma !== ext.idioma) continue;
      const conf = String(d.confianca ?? 'baixa').toLowerCase();
      achados.push({
        novo: novo.chave,
        existente: ext.chave,
        confianca: conf === 'alta' || conf === 'media' ? conf : 'baixa',
        motivo: String(d.motivo ?? '').slice(0, 200),
      });
    }
  }
  return achados;
}

// ─────────────────────────────────────────────────────────────────────────────
// Extração do título real a partir da descrição do vídeo (modo TMDB do canal)
// ─────────────────────────────────────────────────────────────────────────────

export interface TituloExtraido {
  titulo: string;
  ano: number | null;
}

/** Quantos itens por chamada na extração de títulos. */
const TIT_LOTE = 20;

/**
 * Descobre o título real (e ano) de cada vídeo lendo o NOME DO ARQUIVO **e** a
 * DESCRIÇÃO/legenda que acompanha a mensagem. Usado no modo TMDB: o título certo
 * costuma estar no texto que acompanha o vídeo, enquanto o nome do arquivo vem
 * poluído (site, "1080p", "WEB-DL", extensão…).
 *
 * Preserva o código de episódio ("S01E02") quando houver — a detecção de série
 * depende dele. Devolve um mapa `chave -> título`; chave ausente = sem título
 * claro (o chamador mantém o nome do arquivo). Em erro/sem chave devolve vazio:
 * a IA é um reforço, nunca um bloqueio.
 */
export async function extrairTitulos(
  itens: { chave: string; arquivo: string; descricao: string }[],
): Promise<Map<string, TituloExtraido>> {
  const out = new Map<string, TituloExtraido>();
  if (!itens.length || !config.geminiApiKey) return out;

  for (let ini = 0; ini < itens.length; ini += TIT_LOTE) {
    const lote = itens.slice(ini, ini + TIT_LOTE);
    const lista = lote
      .map((n, i) => {
        const linhas = [`I${i + 1}.`];
        if (n.arquivo) linhas.push(`   arquivo: ${n.arquivo.slice(0, 200)}`);
        if (n.descricao) linhas.push(`   descrição: ${n.descricao.replace(/\s+/g, ' ').slice(0, 700)}`);
        return linhas.join('\n');
      })
      .join('\n\n');

    const prompt =
      `Cada item abaixo é um vídeo, com o NOME DO ARQUIVO e a DESCRIÇÃO que o acompanha.\n\n` +
      `${lista}\n\n` +
      `Para CADA item, descubra o TÍTULO REAL do filme ou da série. Use as duas ` +
      `informações: o nome do arquivo costuma vir poluído e a descrição costuma ` +
      `trazer o título correto.\n` +
      `Regras:\n` +
      `- Remova do título: domínios/sites, "1080p", "720p", "4K", "WEB-DL", "BluRay", ` +
      `"HDR", "Dublado", "Legendado", "x264", "AAC", extensões (.mp4/.mkv/.avi) e tags ` +
      `entre colchetes.\n` +
      `- NÃO traduza e NÃO invente: devolva o título como está escrito.\n` +
      `- Se for série e houver código de episódio (S01E02, 1x02, "T1 EP2"), PRESERVE ` +
      `esse código no FIM do título (ex.: "Breaking Bad S01E02").\n` +
      `- "ano": o ano de lançamento, só se aparecer no texto (senão null).\n` +
      `- Se não der para identificar nenhum título, use "titulo": null.\n\n` +
      `Responda APENAS com JSON, sem markdown:\n` +
      `{"titulos":[{"chave":"I1","titulo":"...","ano":2010}]}`;

    const txt = await chamar(
      prompt,
      'Você identifica o título de filmes e séries a partir do nome do arquivo e da descrição. Responda só JSON, sem comentários.',
    );
    if (!txt) continue;

    let j: unknown;
    try {
      j = JSON.parse(txt.replace(/^```(?:json)?|```$/gm, '').trim());
    } catch {
      logger.warn({ resposta: txt.slice(0, 200) }, 'gemini devolveu JSON inválido na extração de título');
      continue;
    }
    const bruto = Array.isArray(j) ? j : (j as { titulos?: unknown } | null)?.titulos;
    const arr = Array.isArray(bruto) ? (bruto as Record<string, unknown>[]) : [];
    for (const d of arr) {
      const iTit = indiceDe(d.chave);
      if (iTit === null || iTit < 1 || iTit > lote.length) continue;
      const titulo = String(d.titulo ?? '').replace(/\s+/g, ' ').trim();
      if (titulo.length < 2) continue;
      const anoN = Number(d.ano);
      out.set(lote[iTit - 1].chave, {
        titulo: titulo.slice(0, 200),
        ano: Number.isInteger(anoN) && anoN >= 1900 && anoN <= 2100 ? anoN : null,
      });
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Segmentação de séries em um canal do Telegram (28/10/2026)
// ─────────────────────────────────────────────────────────────────────────────
//
// Um canal como `t.me/hesoundofmagic` tem VÁRIAS séries misturadas; os códigos
// de episódio nem sempre estão no nome do arquivo (muitas vezes só na descrição
// ou implícitos na ordem). Antes o import só via `detectSeries` no nome do
// arquivo: reconhecia UMA série e jogava o resto "sem SxxExx". A IA agora lê o
// conjunto (nome + descrição) e devolve PARA CADA vídeo: de qual série é, a
// temporada e o episódio.

export interface SegmentoIA {
  /** Série a que o vídeo pertence (título limpo). */
  serie: string;
  temporada: number;
  episodio: number;
  /** [28/10/2026] Idioma da versão, quando dá pra saber: 'dub' | 'leg'. */
  idioma?: 'dub' | 'leg';
}

/** Quantos itens por chamada (as descrições podem ser longas). */
const SEG_LOTE = 30;

/**
 * Só aceita inteiro ≥ 0 — temporada/episódio 0 é válido (especiais "S00").
 */
function inteiroNaoNegativo(n: unknown): number | null {
  const v = Number(n);
  return Number.isInteger(v) && v >= 0 ? v : null;
}

/**
 * A IA lê o lote de vídeos (nome do arquivo + descrição) e agrupa por série.
 * Devolve mapa `chave -> {serie, temporada, episodio}`; o que não casar fica
 * FORA do mapa — o chamador cai na detecção pelo nome do arquivo (comportamento
 * antigo). Sem chave/erro: mapa vazio (IA é reforço, nunca bloqueio).
 */
export async function segmentarSeries(
  itens: { chave: string; arquivo: string; descricao: string }[],
): Promise<Map<string, SegmentoIA>> {
  const out = new Map<string, SegmentoIA>();
  if (!itens.length || !config.geminiApiKey) return out;

  for (let ini = 0; ini < itens.length; ini += SEG_LOTE) {
    const lote = itens.slice(ini, ini + SEG_LOTE);
    const lista = lote
      .map((n, i) => {
        const linhas = [`I${i + 1}.`];
        if (n.arquivo) linhas.push(`   arquivo: ${n.arquivo.slice(0, 200)}`);
        if (n.descricao) linhas.push(`   descrição: ${n.descricao.replace(/\s+/g, ' ').slice(0, 500)}`);
        return linhas.join('\n');
      })
      .join('\n\n');

    const prompt =
      `Abaixo estão vídeos de UM canal do Telegram. Fotos/descrições indicam a qual ` +
      `série cada vídeo pertence.\n\n${lista}\n\n` +
      `Tarefas:\n` +
      `1. Agrupe os vídeos por SÉRIE de origem (use a ordem do canal, "Parte 1/2", ` +
      `"Parte 2", fatias tipo "Temporada Completa" e a semelhança dos nomes).\n` +
      `2. Para cada vídeo diga a SÉRIE (título limpo, sem "1080p", sem site, sem ` +
      `extensão; NÃO invente título que não dá para inferir) e QUAL temporada e ` +
      `episódio aquele vídeo é, INCLUINDO inferência pela ordem/contagem na ` +
      `descrição (ex.: "Temporada 1 completa 26 eps" em ordem → S01E01..E26).\n` +
      `3. Se não conseguir dizer a série com segurança, não inclua o item.\n` +
      `4. Temporada/episódio: inteiros ≥ 0 (0 = especial). Quando houver código ` +
      `explícito (S01E02, 1x02), ele vence a inferência.\n` +
      `5. IDIOMA: se o arquivo/descrição indicar a versão, diga 'dub' quando ` +
      `DUB/Dublado/dublada e 'leg' quando LEGENDADO/Legendado/LEG. Dublado e ` +
      `legendado da mesma série são versões DIFERENTES (no canal DUB ≠ LEG).\n\n` +
      `Responda APENAS com JSON, sem markdown:\n` +
      `{"seg":[{"chave":"I1","serie":"...","temporada":1,"episodio":2,"idioma":"dub"}]}`;

    const txt = await chamar(
      prompt,
      'Você organiza vídeos de um canal do Telegram em séries, temporadas e episódios. Responda só JSON, sem comentários.',
    );
    if (!txt) continue;

    let j: unknown;
    try {
      j = JSON.parse(txt.replace(/^```(?:json)?|```$/gm, '').trim());
    } catch {
      logger.warn({ resposta: txt.slice(0, 200) }, 'gemini devolveu JSON inválido na segmentação de séries');
      continue;
    }
    const arr = (Array.isArray(j) ? j : (j as { seg?: unknown } | null)?.seg) as Record<string, unknown>[] | null;
    if (!arr) continue;
    for (const d of arr) {
      const i = Number(String(d.chave ?? '').replace(/^I/i, '')) - 1;
      if (!Number.isInteger(i) || i < 0 || i >= lote.length) continue;
      const serie = String(d.serie ?? '').replace(/\s+/g, ' ').trim();
      if (serie.length < 2) continue;
      const temporada = inteiroNaoNegativo(d.temporada) ?? 0;
      const episodio = inteiroNaoNegativo(d.episodio) ?? 0;
      const rawIdioma = String(d.idioma ?? '').toLowerCase();
      const idioma = rawIdioma.startsWith('dub') ? 'dub'
        : /^(leg|legend|sub)/.test(rawIdioma) ? 'leg'
        : undefined;
      out.set(lote[i].chave, { serie: serie.slice(0, 200), temporada, episodio, idioma });
    }
  }
  return out;
}

/**
 * Dá a cada SÉRIE (título) uma categoria EXISTENTE do catálogo. Usado no import
 * de canal no modo "categoria por série": a IA casa o tema da série com as
 * categorias que já estão no ar (em vez de criar categoria por título, o que
 * inundaria o catálogo). Sem chave/erro: mapa vazio — o chamador usa a
 * categoria do canal como fallback.
 */
export async function categoriasPorSerie(
  series: string[],
  categorias: { slug: string; name: string }[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!series.length || !categorias.length || !config.geminiApiKey) return out;

  const listaSeries = series.map((s, i) => `S${i + 1}. ${s}`).join('\n');
  const listaCats = categorias.map((c, i) => `${i + 1}. ${c.name}`).join('\n');
  const prompt =
    `Séries a classificar:\n${listaSeries}\n\n` +
    `Categorias JÁ EXISTENTES no catálogo:\n${listaCats}\n\n` +
    `Para cada série, escolha o NÚMERO da categoria cujo tema combina (conteúdo ` +
    `e público-alvo). Não existe categoria nova: escolha a mais próxima ou null.\n\n` +
    `Responda APENAS com JSON, sem markdown:\n` +
    `{"mapa":[{"serie":"S1","categoria":3},{"serie":"S2","categoria":null}]}`;

  const txt = await chamar(
    prompt,
    'Você classifica séries em categorias existentes de um catálogo. Responda só JSON, sem comentários.',
  );
  if (!txt) return out;

  let j: unknown;
  try {
    j = JSON.parse(txt.replace(/^```(?:json)?|```$/gm, '').trim());
  } catch {
    logger.warn({ resposta: txt.slice(0, 200) }, 'gemini devolveu JSON inválido no mapa de categorias');
    return out;
  }
  const arr = (Array.isArray(j) ? j : (j as { mapa?: unknown } | null)?.mapa) as Record<string, unknown>[] | null;
  if (!arr) return out;
  const porIdx = new Map(categorias.map((c, i) => [i + 1, c]));
  for (const d of arr) {
    const i = Number(String(d.serie ?? '').replace(/^S/i, '')) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= series.length) continue;
    const nCat = inteiroPositivo(d.categoria);
    if (nCat === null || !porIdx.has(nCat)) continue;
    out.set(series[i], porIdx.get(nCat)!.slug);
  }
  return out;
}
