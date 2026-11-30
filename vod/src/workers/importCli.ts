const usage = `Uso: npm run import -- <url_m3u> [limite_opcional]`;

async function main() {
  const url = process.argv[2];
  if (!url) {
    console.error(usage);
    process.exit(1);
  }
  const limit = Number.parseInt(process.argv[3] ?? '0', 10) || undefined;
  const { importM3U } = await import('../services/importer.ts');
  const r = await importM3U(url, { limit });
  console.log(JSON.stringify({ ...r, msg: 'import ok' }));
  process.exit(0);
}

main().catch((e) => {
  console.error('ERRO no import:', (e as Error).message);
  process.exit(1);
});