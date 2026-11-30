/** Gêneros por palavras-chave (heurística). Ordem importa: primeira combina. */

export interface CategoryDef {
  slug: string;
  name: string;
  keywords: string[];
}

export const GENERO_KEYWORDS: CategoryDef[] = [
  { slug: 'acao', name: 'Ação', keywords: ['acao', 'action', 'furioso', 'velozes', 'missao', 'assassinato', 'mercenario', 'ataque', 'explosivo', 'vinganca', 'vingadores', 'john wick', 'duro de matar', 'atirador', 'mercenari', 'resgate', 'agente', 'furtivo', 'impossivel', 'bad boys', 'aniquilador', 'commando', 'wolverine', 'hanstorm', 'hlacklist'] },
  { slug: 'aventura', name: 'Aventura', keywords: ['aventura', 'adventure', 'tesouro', 'piratas', 'jurassic', 'indiana jones', 'mundo perdido', 'expedicao', 'selva', 'mumia', 'nautilus', 'ilha misteriosa'] },
  { slug: 'comedia', name: 'Comédia', keywords: ['comedia', 'comedy', 'engracado', 'zorrilho', 'as branquelas', 'atormentado', 'loucuras', 'amaldiçoado', 'maluco', 'atrapalhado', 'mentiroso', 'golpe', 'festa', 'bagunca', 'desastrado'] },
  { slug: 'drama', name: 'Drama', keywords: ['drama', 'dramatico', 'interstellar', 'interestelar', 'gigantes de aco', 'gladiador', 'rei leao', 'titanic', 'listas de schindler', 'um sonho de liberdade', 'a vida e bela', 'bom brasileiro', 'meu pai'] },
  { slug: 'terror', name: 'Terror', keywords: ['terror', 'horror', 'annabelle', 'invocacao', 'hereditario', 'a freira', 'ouija', 'atormenta', 'zumbi', 'morte', 'premonicao', 'diabo', 'possessao', 'amityville', 'pesadelo'] },
  { slug: 'ficcao_cientifica', name: 'Ficção Científica', keywords: ['ficcao', 'sci-fi', 'scifi', 'space', 'espaco', 'alien', 'androide', 'robo', 'matrix', 'star wars', 'star trek', 'galaxia', 'planeta', 'futuro', 'maquina do tempo', 'duna', 'cyborg', 'clone', 'apocalypse', 'exterminador', 'transformers', 'interestelar', 'interestellar', 'gravidade', 'ad astra'] },
  { slug: 'romance', name: 'Romance', keywords: ['romance', 'amor', 'cinderela', 'relampago', 'diario', 'antes de', 'com voce', 'eterno', 'beijo', 'casamento', 'noiva', 'pousando no amor', 'descendants of the sun', 'red balloon'] },
  { slug: 'animacao', name: 'Animação', keywords: ['animacao', 'animated', 'disney', 'pixar', 'toy story', 'frozen', 'shrek', 'minions', 'era do gelo', 'procurando', 'monstros', 'moana', 'encanto', 'zootopia', 'turma da monica', 'scooby', 'tom e jerry', 'dragon ball', 'naruto', 'pokemon', 'meu malvado', 'divertida', 'red', 'lightyear', 'gato de botas', 'madagascar', 'kung fu panda', 'hotel transilvania'] },
  { slug: 'suspense', name: 'Suspense', keywords: ['suspense', 'thriller', 'psicologico', 'enigma', 'codigo', 'da vinci', 'inferno', 'origem', 'identidade', 'cidade de deus', 'olho por olho', 'fugitivo', 'armadilha', 'silencio'] },
  { slug: 'fantasia', name: 'Fantasia', keywords: ['fantasia', 'fantasy', 'harry potter', 'senhor dos aneis', 'hobbit', 'cronicas de narnia', 'wand', 'magico', 'dragao', 'feiticeiro', 'reino', 'mago'] },
  { slug: 'esporte', name: 'Esporte', keywords: ['esporte', 'esportes', 'boxe', 'futebol', 'mma', 'luta', 'corrida', 'f1', 'basquete', 'tenis', 'nadador', 'lutador'] },
  { slug: 'historico', name: 'Histórico', keywords: ['historico', 'guerra mundial', 'patton', 'napoleao', 'cleopatra', 'gladiador', 'centuriao', '1500', 'esparta'] },
  { slug: 'guerra', name: 'Guerra', keywords: ['guerra', 'war', '1917', 'dunkirk', 'save private ryan', 'resgate do soldado ryan', 'bastardos', 'jojo rabbit', 'vinganca', 'svastika', 'batalha', 'invasao', 'exercito', 'comandante'] },
  { slug: 'crime', name: 'Crime', keywords: ['crime', 'mafia', 'godo', 'gangster', 'traf', 'policial', 'investig', 'detetive', 'narcos', 'cartel', 'assalto', 'golpe do'] },
  { slug: 'familia', name: 'Família', keywords: ['familia', 'family', 'infantil', 'criancas', 'kids', 'pets'] },
  { slug: 'musical', name: 'Musical', keywords: ['musical', 'mamma mia', 'canta', 'rock', 'show', 'concerto'] },
  { slug: 'documentario', name: 'Documentário', keywords: ['documentario', 'documentary', 'doc.', 'docuseries'] },
  { slug: 'dorama', name: 'Dorama', keywords: ['dorama', 'kdrama', 'k-drama', 'drama coreano', 'drama chinês', 'drama coreano', 'south korea', 'love in the moonlight', 'red balloon', 'descendants of the sun', 'pousando no amor', 'moon lovers', 'goblin'] },
  { slug: 'novela', name: 'Novela', keywords: ['novela', 'novelas', 'soap opera', 'telenovela', 'mexicana', 'mexicanas', 'venezolana', 'colombiana', 'argentina'] },
  { slug: 'anime', name: 'Anime', keywords: ['anime'] },
  { slug: 'reality', name: 'Reality', keywords: ['reality', 'realities', 'reality show', 'pesquisa'] },
  { slug: 'policial', name: 'Policial', keywords: ['policial', 'policia', 'law enforcement', 'delegacia', 'detetive', 'csi', 'ncsi', 'homicidio'] },
];

/** Categoria padrão quando nada resolve. */
export const GENERO_DEFAULT = 'outros';

/**
 * Tabela canônica: mapeia variações de escrita da MESMA categoria
 * (acento, plural, símbolos decorativos) para um único slug/nome.
 * Chaves normalizadas (sem acento, lowercase, espaços colapsados).
 * Inclui categorias de provedores Xtream além dos gêneros clássicos.
 */
const CATEGORY_CANON: Record<string, { slug: string; name: string }> = {};
function canon(slug: string, name: string, ...alias: string[]) {
  const s = slug.replace(/\s+/g, '_');
  for (const a of alias) CATEGORY_CANON[normalizeKey(a)] = { slug: s, name };
  CATEGORY_CANON[normalizeKey(s)] = { slug: s, name };
}
// gêneros clássicos
canon('acao', 'Ação', 'acao', 'açoes', 'acoes', 'action', 'ações', 'açoẽs', 'açao', 'acção', 'acções');
canon('aventura', 'Aventura', 'aventura', 'aventuras', 'adventure');
canon('comedia', 'Comédia', 'comedia', 'comedias', 'comédia', 'comédias', 'comedy');
canon('drama', 'Drama', 'drama', 'dramas');
canon('terror', 'Terror', 'terror', 'horror', 'terro');
canon('suspense', 'Suspense', 'suspense', 'thriller', 'suspences');
canon('ficcao_cientifica', 'Ficção Científica', 'ficcao_cientifica', 'ficcao', 'fccao', 'ficcao ci', 'ficcao cientifica', 'ficção', 'ficções', 'sci fi', 'scifi', 'sci-fi', 'ficcion');
canon('fantasia', 'Fantasia', 'fantasia', 'fantasias', 'fantasy');
canon('romance', 'Romance', 'romance', 'romances');
canon('animacao', 'Animação', 'animacao', 'animaçao', 'animação', 'animaçoes', 'animacoes', 'animated', 'animado', 'desenho', 'desenhos', 'cartoon', 'animado');
canon('esporte', 'Esporte', 'esporte', 'esportes', 'sport', 'sports', 'esportitvoco', 'esportivo');
canon('historico', 'Histórico', 'historico', 'histórico', 'historia', 'historias', 'history');
canon('guerra', 'Guerra', 'guerra', 'war', 'guerras', ' guerra');
canon('crime', 'Crime', 'crime', 'crimes', 'mafia', 'gangster', 'policial', 'policiais', 'police');
canon('familia', 'Família', 'familia', 'família', 'family', 'infantil', 'infantis', 'criancas', 'crianças', 'kids');
canon('musical', 'Musical', 'musical', 'musicais', 'musica', 'music', 'show');
canon('documentario', 'Documentário', 'documentario', 'documentários', 'documentary', 'documentarios', 'doc');
// séries
canon('dorama', 'Dorama', 'dorama', 'doramas', 'k-drama', 'kdrama', 'dramas coreanos', 'drama coreano', 'korean drama');
canon('novela', 'Novela', 'novela', 'novelas', 'telenovela', 'telenovelas', 'soap opera', 'mexicana', 'mexicanas', 'novela mexicana', 'novelas mexicanas', 'novela brasil', 'novela brasileira', 'novelas brasileiras', 'brasileira', 'brasileiras', 'venezolana', 'venezolanas', 'argentina', 'argentinas', 'colombiana', 'colombianas');
canon('anime', 'Anime', 'anime', 'animes', 'animacao jp', 'animes', 'animes online');
canon('reality', 'Reality', 'reality', 'realities', 'reality show', 'real shows');
canon('legendados', 'Legendados', 'legendado', 'legendados', 'legendadas', 'legendada', 'legendado pt', 'dublado');
canon('dublados', 'Dublados', 'dublado', 'dublados', 'dublados');
canon('nacionais', 'Nacionais', 'nacional', 'nacionais', 'nacional', 'brasileiros', 'brasileiro', 'brazil', 'pt br');
canon('lancamentos', 'Lançamentos', 'lancamentos', 'lançamentos', 'lancamento', 'novidade', 'novidades', 'recém', 'recem');
canon('4k', '4K', '4k', '4k ultra HD', '4k hdr', 'uhd', 'ultra hd', '4k ultra', '4k hd', '8k');
canon('cinema', 'Cinema', 'cinema', 'cinemas', 'cinema movies', 'film', 'films');
canon('faroeste', 'Faroeste', 'faroeste', 'western', 'faroestes', 'westerns');
canon('pedidos', 'Pedidos', 'pedido', 'pedidos', 'requests');
canon('natalino', 'Natalino', 'natalino', 'natal', 'christmas', 'natalinos');
canon('religiosos', 'Religiosos', 'religioso', 'religiosos', 'gospel', 'cristao', 'cristãos', 'religiao');
canon('dramas curtas', 'Dramas Curtos', 'drama curto', 'dramas curtos', 'dramas curtas', 'curta');
canon('lancamentos 4k', 'Lançamentos 4K', 'lancamentos 4k', '4k lancamentos', 'lançamentos 4k', '4k lançamentos');
canon('hbo', 'HBO', 'hbo', 'hbo max', 'hbo plus');
canon('prime video', 'Prime Video', 'prime video', 'prime', 'amazon prime');
canon('netflix', 'Netflix', 'netflix', 'netflix originals', 'netflix filmes');
canon('disney', 'Disney', 'disney', 'disney plus', 'disney+');
canon('start', 'Start', 'start', 'start ', 'startv');
canon('paramount', 'Paramount', 'paramount', 'paramount plus');
canon('apple tv', 'Apple TV', 'apple tv', 'apple', 'appletv');
canon('universal', 'Universal', 'universal', 'universal pictures', 'universal films');
canon('canal brasil', 'Canal Brasil', 'canal brasil', 'canal brasil');
canon('extras', 'Extras', 'extra', 'extras', 'bonus', 'bônus', 'bastidores');
// relacionamentos escritos juntos caracteres especiais
canon('dorama', 'Dorama', 'doramascoreano', 'doramas coreanos');
// conteúdo adulto: centraliza TODAS as variações de grupo numa categoria só, para
// não vazar para gêneros comuns (a origem usa "♥️FILMES || ADULTOS",
// "⚡XXX Adultos +18" — cuja categoria parseada vira "18"). Nunca vai para a TMDB.
canon('adultos', 'ADULTOS', 'adultos', 'adulto', 'adults', 'xxx', 'xxx adultos',
  'xxx adultos 18', 'porn', 'porno', 'pornografia', 'erotico', 'erotica', '+18', '18');

/** Detecta grupo de conteúdo adulto (sinal de origem, o mais confiável). */
function ehGrupoAdulto(s: string): boolean {
  return /(^|\s)(adult|adulto|adultos|xxx|porn|porno|pornografia|erotic\w*)(\s|$)/.test(normalizeKey(s))
    || normalizeKey(s) === '18';
}

/** Normaliza chave de categoria: sem acento, lowercase, remove símbolos e colapsa espaços. */
function normalizeKey(s: string): string {
  return normalizeVec(s).replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/**
 * Resolve a categoria de um item de playlist.
 *
 * Ordem: (1) tabela canônica a partir do group-title (variações → slug único);
 * (2) heurística por palavras-chave no group-title; (3) heurística no nome do
 * título; (4) use o próprio group-title como categoria quando ele tiver conteúdo.
 */
export function resolveGenero(groupCat: string, rawName: string): CategoryDef {
  if (ehGrupoAdulto(groupCat)) return { slug: 'adultos', name: 'ADULTOS', keywords: [] };
  const key = normalizeKey(groupCat);
  const canonical = key && CATEGORY_CANON[key];
  if (canonical) return { slug: canonical.slug, name: canonical.name, keywords: [] };

  const fromGroup = detectGenero(groupCat);
  if (fromGroup.slug !== GENERO_DEFAULT && groupCat.trim()) return fromGroup;

  // group-title genérico (ex.: "Filmes", "Séries") → heurística no nome
  const fromName = detectGenero(rawName);
  if (fromName.slug !== GENERO_DEFAULT) return fromName;

  // groupCat não mapeado mas com conteúdo → usa o próprio group title
  const clean = groupCat.trim();
  if (clean) {
    return { slug: slugify(clean), name: clean, keywords: [] };
  }
  return { slug: GENERO_DEFAULT, name: 'Outros', keywords: [] };
}

export function detectGenero(raw: string): CategoryDef {
  const norm = ' ' + normalizeVec(raw) + ' ';
  for (const def of GENERO_KEYWORDS) {
    for (const kw of def.keywords) {
      const k = normalizeVec(kw);
      for (const variant of slugVariants(k)) {
        if (variant.includes(' ')) {
          if (norm.includes(' ' + variant + ' ')) return def;
        } else if (new RegExp(`\\b${escapeRe(variant)}\\b`).test(norm)) {
          return def;
        }
      }
    }
  }
  return { slug: GENERO_DEFAULT, name: 'Outros', keywords: [] };
}

function slugVariants(s: string): string[] {
  const out = [s];
  if (s.endsWith('s') && s.length > 3) out.push(s.slice(0, -1));
  if (!s.endsWith('s') && s.length > 2) out.push(`${s}s`);
  return out;
}

function slugify(s: string): string {
  return normalizeVec(s).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || GENERO_DEFAULT;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeVec(s: string): string {
  return s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

export function categoriasFilmes(): CategoryDef[] {
  return GENERO_KEYWORDS;
}