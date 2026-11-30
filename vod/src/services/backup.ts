/**
 * Backup/restauração do sistema VOD.
 *
 * O que é INSUBSTITUÍVEL e vai no backup: o banco PostgreSQL. Ele carrega
 * `telegram_files` com message_id/file_id de cada parte — são esses IDs que
 * fazem o player resolver os links. Sem eles o catálogo continua listado mas
 * nenhum vídeo toca. O `.env` entra porque tem os tokens dos bots e o domínio
 * fixo; o código entra para não precisar reconfigurar do zero.
 *
 * O que NÃO entra (e por quê): os bytes dos vídeos. Eles já estão no Telegram,
 * que é o storage final. Baixar 700 GB de volta seria impossível e não
 * acrescentaria nada — o que importa é a referência.
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config/config.ts';
import { q } from '../db/client.ts';

export const BACKUP_DIR = process.env.BACKUP_DIR ?? '/root/vod/backups';

// Vai junto do src/ para a restauração ter como instalar as dependências: sem
// package.json a VPS nova fica sem o grammy e a API nem sobe.
const ARQUIVOS_RAIZ = ['package.json', 'package-lock.json', 'tsconfig.json'];

/** Roda um comando e devolve stdout. Lança se sair com código != 0. */
function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += String(d)));
    p.stderr.on('data', (d) => (err += String(d)));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd} saiu ${code}: ${err.slice(-400)}`)),
    );
  });
}

export interface BackupInfo {
  arquivo: string;
  criadoEm: string;
  tamanhoBytes: number;
  tamanhoHumano: string;
  conteudo: Array<{ nome: string; descricao: string; bytes: number }>;
  estatisticas: {
    videos: number;
    concluidos: number;
    series: number;
    partesTelegram: number;
    categorias: number;
  };
}

function humano(b: number): string {
  if (b >= 1073741824) return `${(b / 1073741824).toFixed(1)} GB`;
  if (b >= 1048576) return `${(b / 1048576).toFixed(0)} MB`;
  return `${(b / 1024).toFixed(0)} KB`;
}

/**
 * Gera um backup. Faz dump do banco com formato custom (comprimido e
 * restaurável via pg_restore), copia o .env e o código-fonte, e grava um
 * MANIFESTO com o que tem dentro + o passo a passo da restauração.
 */
export async function gerarBackup(): Promise<BackupInfo> {
  await mkdir(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = join(BACKUP_DIR, `vod-${stamp}`);
  await mkdir(dir, { recursive: true });

  // 1) Banco: o arquivo mais importante do backup.
  //    O Postgres roda em container, então pg_dump não existe no PATH do host.
  //    Tentamos o binário local e caímos para `docker exec` no container.
  const dump = join(dir, 'banco.dump');
  const dumpLocal = await run('pg_dump', ['--version']).then(() => true).catch(() => false);
  if (dumpLocal) {
    await run('pg_dump', ['-Fc', '--no-owner', '--no-acl', config.databaseUrl, '-f', dump]);
  } else {
    const { user, db } = (() => {
      const m = /postgres:\/\/([^:]+):([^@]+)@[^/]+\/([^?]+)/.exec(config.databaseUrl);
      return m ? { user: m[1], db: m[3] } : { user: undefined, db: undefined };
    })();
    await run('sh', ['-c',
      `docker exec vod-postgres pg_dump -U ${user ?? 'vod'} -d ${db ?? 'vod'} -Fc --no-owner --no-acl > ${dump}`,
    ]);
  }

  // 2) Configuração com os segredos (tokens dos bots, domínio fixo).
  //    REDACT=1 grava o .env sem os valores: serve para instalar em outra
  //    máquina e validar o catálogo sem distributing os tokens do bot.
  const envPath = join(dir, 'env.backup');
  const envOrigem = join(process.cwd(), '.env');
  const semSegredo = process.env.REDACT === '1';
  await writeFile(envPath, semSegredo ? await redigirEnv(await read(envOrigem)) : await read(envOrigem), { mode: 0o600 });

// 3) Código-fonte + manifesto de dependências. Caminhos ABSOLUTOS: antes usava
  //    process.cwd() e, se o processo rodasse de outro diretório, o tar falhava
  //    e — como o erro não era propagado — o backup saía sem src.tar.gz.
  //    Sem o prefixo "src", a extração espalha os arquivos soltos na pasta de
  //    destino em vez de recriar /root/vod/src.
  const raiz = process.cwd();
  const srcTar = join(dir, 'src.tar.gz');
  await run('tar', ['czf', srcTar, '-C', raiz, 'src', ...ARQUIVOS_RAIZ.filter((f) => existsSync(join(raiz, f)))]);
  const stSrc = await stat(srcTar);
  if (stSrc.size < 1024) throw new Error('src.tar.gz saiu vazio — o código não entrou no backup');

  const { rows: [s] } = await q<Record<string, number>>(
    `SELECT
       (SELECT count(*) FROM videos)::int AS videos,
       (SELECT count(*) FROM videos WHERE status='COMPLETED')::int AS concluidos,
       (SELECT count(*) FROM videos WHERE is_series)::int AS series,
       (SELECT count(*) FROM telegram_files)::int AS partes,
       (SELECT count(*) FROM categories)::int AS categorias`,
  );

  const conteudo = [
    { nome: 'banco.dump', descricao: 'PostgreSQL completo (catálogo + partes no Telegram)', bytes: (await stat(dump)).size },
    { nome: 'env.backup', descricao: semSegredo ? 'Configuração sem os tokens (REDACT=1)' : 'Tokens dos bots, domínio fixo, senhas', bytes: (await stat(envPath)).size },
    { nome: 'src.tar.gz', descricao: 'Código do sistema', bytes: stSrc.size },
    { nome: 'MANIFESTO.txt', descricao: 'Instruções de restauração', bytes: 0 },
  ];

  const manifesto = await montarManifesto(s, stamp);
  await writeFile(join(dir, 'MANIFESTO.txt'), manifesto);
  const tam = await tamanhoDir(dir);
  conteudo[3].bytes = manifesto.length;

  // Um .tar.gz do diretório inteiro: é o que a pessoa baixa numa VPS nova.
  const tar = `${dir}.tar.gz`;
  await run('tar', ['czf', tar, '-C', BACKUP_DIR, `vod-${stamp}`]);

  const info: BackupInfo = {
    arquivo: `vod-${stamp}.tar.gz`,
    criadoEm: new Date().toISOString(),
    tamanhoBytes: tam,
    tamanhoHumano: humano(tam),
    conteudo,
    estatisticas: {
      videos: s.videos,
      concluidos: s.concluidos,
      series: s.series,
      partesTelegram: s.partes,
      categorias: s.categorias,
    },
  };
  await writeFile(join(dir, 'backup.json'), JSON.stringify(info, null, 2));
  return info;
}

async function read(file: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of createReadStream(file)) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Zera o valor das chaves sensíveis, mantendo o nome da variável. Assim o
 * arquivo ainda serve para instalar em outra máquina (dá para ver as portas,
 * limites e nomes das variáveis) sem carregar os tokens do bot junto.
 */
async function redigirEnv(txt: string): Promise<string> {
  const sensiveis = /TOKEN|SECRET|PASS|API_HASH|CODE|SESSION/i;
  return txt
    .split('\n')
    .map((l) => {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
      if (!m) return l;
      const valor = m[2].replace(/^["']|["']$/g, '');
      // Domínio e chat do VOD não são segredos: mantidos para o link fixo.
      if (!sensiveis.test(m[1])) return l;
      // TELEGRAM_API_ID é só o id da conta; o hash que é segredo.
      if (m[1] === 'TELEGRAM_API_ID') return l;
      return `${m[1]}=`;
    })
    .join('\n');
}

async function tamanhoDir(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? await tamanhoDir(p) : (await stat(p)).size;
  }
  return total;
}

/** Lista os backups já gerados, do mais novo para o mais antigo. */
export async function listarBackups(): Promise<BackupInfo[]> {
  const arquivos = (await readdir(BACKUP_DIR).catch(() => [])).filter((f) => f.endsWith('.tar.gz'));
  const infos: BackupInfo[] = [];
  for (const a of arquivos) {
    const dirName = a.replace(/\.tar\.gz$/, '');
    const json = join(BACKUP_DIR, dirName, 'backup.json');
    try {
      infos.push(JSON.parse(await read(json)) as BackupInfo);
    } catch {
      infos.push({
        arquivo: a,
        criadoEm: (await stat(join(BACKUP_DIR, a))).mtime.toISOString(),
        tamanhoBytes: (await stat(join(BACKUP_DIR, a))).size,
        tamanhoHumano: humano((await stat(join(BACKUP_DIR, a))).size),
        conteudo: [],
        estatisticas: { videos: 0, concluidos: 0, series: 0, partesTelegram: 0, categorias: 0 },
      });
    }
  }
  return infos.sort((a, b) => b.criadoEm.localeCompare(a.criadoEm));
}

export async function apagarBackup(arquivo: string): Promise<void> {
  if (!/^vod-[\w-]+\.tar\.gz$/.test(arquivo)) throw new Error('nome de backup inválido');
  await unlink(join(BACKUP_DIR, arquivo));
}

async function montarManifesto(s: Record<string, number>, stamp: string): Promise<string> {
  return `VOD PREMIUM — BACKUP ${stamp}
================================

Este backup contem TUDO que o sistema precisa para voltar a funcionar
identico em outra VPS, sem reenviar nenhum video ao Telegram.

O QUE ESTE BACKUP GUARDA
------------------------
1. banco.dump   -> catalogo completo (filmes e series), categorias,
                   generos, Playlists, e o indice de partes no Telegram
                   (message_id / file_id / cdn_path de cada parte).
                   Sao esses dados que fazem os links fixos tocarem.
2. env.backup   -> tokens dos 2 bots, dominio fixo, DATABASE_URL,
                   senhas e limites de upload.
3. src.tar.gz   -> codigo do sistema.

O QUE NAO ESTA AQUI (e por que)
-------------------------------
Os bytes dos videos NAO sao copiados: eles ja estao no Telegram, que e o
storage final. O backup guarda a REFERENCIA (file_id de cada parte), que e
o que permite reproduzir sem ter o arquivo local.

COMO RESTAURAR (passo a passo)
-------------------------------
1. Instale o servidor do Telegram Bot API. O sistema depende dele para
   tocar as partes. Se usar Local Bot API, suba o container apontando
   para o mesmo volume de dados e a mesma API_ID/API_HASH.

2. Suba o PostgreSQL e o Redis:
      docker run -d --name vod-postgres -p 5432:5432 \\
        -e POSTGRES_PASSWORD=<senha> postgres:16
      docker run -d --name vod-redis -p 6379:6379 redis:7

3. Copie este backup para a VPS nova e extraia:
      tar xzf vod-<timestamp>.tar.gz
      cd vod-<timestamp>

4. Restaure o banco (APAGA o banco atual se existir):
      pg_restore -d <database_url> --clean --if-exists banco.dump

5. Copie o codigo e a configuracao:
      cp src.tar.gz /root/vod/ && cd /root/vod && tar xzf src.tar.gz
      cp env.backup /root/vod/.env

6. Instale as dependencias:
      cd /root/vod && npm ci && npx tsc -p tsconfig.json

7. Ajuste no .env APENAS o que muda de maquina:
      - DATABASE_URL e REDIS_URL (host/senha local)
      - BOT_API_DATA_HOST e STORAGE_PARTS_DIR (caminhos locais)
      - DOWNLOAD_DIR e CACHE_DIR
      NAO precisa mexer: BOT_TOKEN, BOT_TOKEN2, VOD_DOMAIN, ADMIN_TG_ID,
      TELEGRAM_API_ID/HASH, TG_STORAGE_CHAT_* (o dominio e os canais sao os
      mesmos, e o link fixo so funciona se o dominio nao mudar).

8. Crie os servicos systemd (copie de /root/vod/deploy/ se existir) e suba:
      systemctl enable --now vod-api vod-worker

9. Confirme que o catalogo voltou:
      curl -s http://127.0.0.1:8081/bot<TOKEN>/getMe
      e abra no bot: /filmes  e  /series

ESTADO NO MOMENTO DO BACKUP
---------------------------
Videos no catalogo : ${s.videos}
  ja concluidos     : ${s.concluidos}
  de serie          : ${s.series}
Partes no Telegram : ${s.partes}
Categorias         : ${s.categorias}
`;
}
