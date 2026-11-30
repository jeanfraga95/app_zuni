/**
 * Detecção de CANAL AO VIVO (stream) para mantê-lo FORA do catálogo VOD.
 *
 * POR QUE EXISTE
 * As fontes Xtream entregam, no MESMO M3U, filmes/séries e canais ao vivo. Um
 * canal ao vivo não tem duração real: o provedor devolve um trecho curto (ou um
 * placeholder), então ele virava um "vídeo" de poucos segundos e ficava subindo
 * partes pequenas sem parar. Só queremos filmes e séries.
 *
 * SINAIS (nesta ordem)
 *  - GRUPO: `CANAIS | ...`, `CANAIS || ...`, `24h CANAIS || ...` (ragnarplay);
 *  - VOD explícito da Xtream: caminho `/movie/` ou `/series/`
 *    (ex.: `http://host/movie/user/pass/123.mp4`) → NÃO é canal;
 *  - ARQUIVO de vídeo: termina em .mp4/.mkv/... (inclui o sufixo `#.mp4` da
 *    ragnarplay) → NÃO é canal;
 *  - STREAM: termina em `.m3u8` / `/m3u8` / `.ts` → canal ao vivo.
 *
 * O caminho/arquivo de VOD tem prioridade sobre o palpite de stream, para não
 * descartar um filme servido por HLS. Na dúvida, NÃO descarta (preferimos manter
 * um VOD duvidoso a perder conteúdo bom).
 */
export function ehCanalAoVivo(url: string, groupTitle?: string | null): boolean {
  const grupo = (groupTitle ?? '').toLowerCase();
  if (/\bcanais?\b/.test(grupo)) return true;

  const u = (url ?? '').toLowerCase();
  if (u.includes('/movie/') || u.includes('/series/')) return false;
  if (/\.(mp4|mkv|avi|mov|wmv|flv)(#|$|\?)/.test(u)) return false;
  if (/(\.m3u8|\/m3u8|\.ts)(#|$|\?)/.test(u)) return true;
  return false;
}
