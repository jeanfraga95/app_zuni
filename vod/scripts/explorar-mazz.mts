/**
 * Explora o canal @Mazzaropi_filmes (leitura, sem download) e lista o que tem:
 * total de mensagens, quantas têm documento/arquivo e os tamanhos. Serve para
 * dimensionar o import antes de baixar.
 *
 * Uso: ALVO=Mazzaropi_filmes npx tsx scripts/explorar-mazz.mts
 */
import { criarCliente } from '../src/mtproto/client.ts';
import { Api } from 'telegram';

const ALVO = process.env.ALVO ?? 'Mazzaropi_filmes';

const client = await criarCliente();

const chan = await client.getEntity(ALVO);
const titulo = 'title' in chan ? String(chan.title) : String(chan.id);
console.log(`canal: ${titulo} | id=${chan.id} | inscritos=${'participantsCount' in chan ? chan.participantsCount : '?'}`);

let total = 0;
let comDoc = 0;
let comFoto = 0;
let bytes = 0;
const amostra: string[] = [];

for await (const m of client.iterMessages(chan, { limit: 5000 })) {
  total++;
  const legenda = (m.message ?? '').replace(/\s+/g, ' ').slice(0, 80);
  if (m.media) {
    const cn = m.media.className;
    if (cn === 'MessageMediaPhoto') {
      comFoto++;
    } else if (cn === 'MessageMediaDocument') {
      const doc = (m.media as Api.MessageMediaDocument).document as Api.Document;
      if (doc && 'attributes' in doc) {
        const attrVideo = doc.attributes.find((a): a is Api.DocumentAttributeVideo => a instanceof Api.DocumentAttributeVideo);
        const nomeAttr = doc.attributes.find((a): a is Api.DocumentAttributeFilename => a instanceof Api.DocumentAttributeFilename);
        const nome = nomeAttr ? nomeAttr.fileName : '(sem nome)';
        comDoc++;
        bytes += Number(doc.size ?? 0);
        if (amostra.length < 30) {
          const mb = (Number(doc.size ?? 0) / 1024 / 1024).toFixed(0);
          const dur = attrVideo ? `${Math.round(attrVideo.duration)}s` : 's/dur';
          amostra.push(`#${m.id} | ${mb}MB | ${dur} | ${nome} | ${legenda}`);
        }
      }
    }
  }
}

console.log(`\ntotal de mensagens: ${total}`);
console.log(`com documento(arquivo): ${comDoc}`);
console.log(`com foto: ${comFoto}`);
console.log(`bytes totais: ${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`);
console.log(`\n--- amostra (primeiras 30 com arquivo) ---`);
for (const l of amostra) console.log(l);

await client.disconnect();
process.exit(0);
