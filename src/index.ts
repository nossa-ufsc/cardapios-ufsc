// CLI: bun src/index.ts <campus> [--dry-run] [--skip-db] [--ingest-only [--file <path>]]
//
// Raspa um campus, faz upsert no Supabase e grava um snapshot versionado em
// data/<campus>.json.
//   --dry-run      apenas imprime o JSON (não toca no banco nem no snapshot).
//   --skip-db      grava o snapshot mas NÃO faz upsert (usado no job de scrape isolado).
//   --ingest-only  lê data/<campus>.json (ou --file <path>), revalida e faz upsert no
//                  Supabase/Convex sem executar raspagem nem parsing de HTML/PDF/DOCX.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CampusScraper, Menu } from './lib/types.js';
import { enviarMenuParaConvex } from './lib/convex.js';
import { salvarMenu } from './lib/supabase.js';
import { validarMenu, LABELS_POR_CAMPUS, MAX_MENU_JSON_BYTES } from './lib/validate.js';
import { hojeBrasilia } from './lib/dates.js';

import { trindade } from './campus/trindade.js';
import { joinville } from './campus/joinville.js';
import { ararangua } from './campus/ararangua.js';
import { curitibanos } from './campus/curitibanos.js';
import { blumenau } from './campus/blumenau.js';
import { cca } from './campus/cca.js';

const SCRAPERS: Record<string, CampusScraper> = {
  // aceita tanto a chave do campus quanto o nome "trindade"
  trindade,
  florianopolis: trindade,
  cca, // 2º RU de Florianópolis (Itacorubi) — chave própria na tabela `menus`
  joinville,
  ararangua,
  curitibanos,
  blumenau,
};

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');

function lerArgFile(argv: string[]): string | undefined {
  const idx = argv.indexOf('--file');
  if (idx === -1) return undefined;
  const valor = argv[idx + 1];
  if (!valor || valor.startsWith('--')) {
    throw new Error('Flag --file exige um caminho de arquivo.');
  }
  return valor;
}

async function persistirNoBanco(campus: string, menu: Menu): Promise<void> {
  await salvarMenu(campus, menu);
  console.error(`✓ Upsert no Supabase concluído (campus=${campus}).`);

  // Transição Supabase → Convex: cópia best-effort, não falha o job.
  try {
    const status = await enviarMenuParaConvex(campus, menu);
    console.error(
      status === 'enviado'
        ? `✓ Enviado ao Convex (restaurantKey=${campus}).`
        : '• CONVEX_SITE_URL/INGEST_API_KEY ausentes: envio ao Convex pulado.'
    );
  } catch (err) {
    console.error(`⚠ Convex: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function lerSnapshotParaIngestao(caminho: string): Promise<Menu> {
  const info = await stat(caminho);
  if (info.size > MAX_MENU_JSON_BYTES) {
    throw new Error(`Snapshot ${caminho} excede o limite de ${MAX_MENU_JSON_BYTES} bytes (${info.size} bytes).`);
  }
  const raw = await readFile(caminho, 'utf8');
  return JSON.parse(raw) as Menu;
}

async function main() {
  const alvo = process.argv[2];
  const dryRun = process.argv.includes('--dry-run');
  const skipDb = process.argv.includes('--skip-db');
  const ingestOnly = process.argv.includes('--ingest-only');
  const fileArg = lerArgFile(process.argv);

  if (!alvo || !SCRAPERS[alvo]) {
    console.error(
      `Uso: bun src/index.ts <${Object.keys(SCRAPERS).join('|')}> [--dry-run | --skip-db | --ingest-only [--file <path>]]`
    );
    process.exit(2);
  }
  if (ingestOnly && (dryRun || skipDb)) {
    console.error('✗ --ingest-only não pode ser combinado com --dry-run ou --skip-db.');
    process.exit(2);
  }

  const scraper = SCRAPERS[alvo];
  const validacaoOpts = {
    labels: LABELS_POR_CAMPUS[scraper.campus] ?? [],
    hoje: hojeBrasilia(),
  };

  if (ingestOnly) {
    const origem = fileArg ?? join(RAIZ, 'data', `${scraper.campus}.json`);
    console.error(`▶ Lendo snapshot de "${scraper.campus}" (${origem})…`);
    const menu = await lerSnapshotParaIngestao(origem);
    validarMenu(menu, validacaoOpts);
    console.error(`✓ Validação de sanidade passou para "${scraper.campus}".`);
    await persistirNoBanco(scraper.campus, menu);
    return;
  }

  console.error(`▶ Raspando campus "${scraper.campus}"…`);
  const menu = await scraper.scrape();
  // Metadados v2 (aditivos — o app antigo ignora chaves desconhecidas).
  menu.versao = 2;
  menu.atualizadoEm = new Date().toISOString();

  // Validação de sanidade ANTES de qualquer persistência: um parse degradado
  // (0 itens, datas vazias, dias trocados, cardápio vencido) deve falhar o job —
  // nunca sobrescrever o dado bom que já está no banco.
  validarMenu(menu, validacaoOpts);
  const dias = Array.isArray(menu.cardapio) ? menu.cardapio : [];
  const comPratos = dias.filter((d) => d.pratos?.length).length;
  console.error(`✓ Validação de sanidade passou (${dias.filter((d) => d.itens.length).length} dias com itens, ${comPratos} com pratos v2).`);

  if (dryRun) {
    console.log(JSON.stringify(menu, null, 2));
    console.error('✓ dry-run: nada foi salvo.');
    return;
  }

  if (skipDb) {
    console.error('• --skip-db: upsert no Supabase/Convex ignorado.');
  } else {
    await persistirNoBanco(scraper.campus, menu);
  }

  const arquivo = join(RAIZ, 'data', `${scraper.campus}.json`);
  await mkdir(dirname(arquivo), { recursive: true });
  await writeFile(arquivo, JSON.stringify(menu, null, 2) + '\n', 'utf8');
  console.error(`✓ Snapshot gravado em data/${scraper.campus}.json`);
}

main().catch((err) => {
  console.error(`✗ Erro: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
