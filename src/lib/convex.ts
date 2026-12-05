// Envio ao Convex (backend novo do app): POST {CONVEX_SITE_URL}/ingest/menu com
// Bearer INGEST_API_KEY — o mesmo esquema do onibus-ufsc. CONVEX_SITE_URL aceita
// vários deployments separados por vírgula (dev e prod); a mesma chave vale nos dois.
//
// TRANSIÇÃO: o Supabase continua sendo o destino principal (o app publicado lê de
// lá). O Convex recebe uma cópia; sem as envs o envio é pulado, e uma falha só
// gera aviso — nunca derruba o job nem impede o upsert no Supabase.

import type { Menu } from './types.js';

export async function enviarMenuParaConvex(
  restaurantKey: string,
  menu: Menu
): Promise<'enviado' | 'sem-config'> {
  const bases = convexSiteUrls();
  const chave = process.env.INGEST_API_KEY;
  if (!bases.length || !chave) return 'sem-config';

  const erros: string[] = [];
  for (let i = 0; i < bases.length; i++) {
    const alvo = `target #${i + 1}`;
    const base = validarBaseConvex(bases[i], alvo);
    if (base instanceof Error) {
      erros.push(`${alvo}: ${base.message}`);
      continue;
    }
    const res = await fetch(`${base}/ingest/menu`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${chave}` },
      body: JSON.stringify({ restaurantKey, menu }),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
    if (res instanceof Error) erros.push(`${alvo}: ${res.message}`);
    else if (!res.ok) erros.push(`${alvo}: HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  if (erros.length) throw new Error(`Convex /ingest/menu -> ${erros.join(' | ')}`);
  return 'enviado';
}

function validarBaseConvex(raw: string, alvo: string): string | Error {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return new Error(`CONVEX_SITE_URL inválido (${alvo})`);
  }
  if (parsed.protocol !== 'https:') {
    return new Error(`CONVEX_SITE_URL deve usar https: (${alvo})`);
  }
  if (parsed.username || parsed.password) {
    return new Error(`CONVEX_SITE_URL não pode conter credenciais (${alvo})`);
  }
  return parsed.toString().replace(/\/$/, '');
}

function convexSiteUrls(): string[] {
  return (process.env.CONVEX_SITE_URL ?? '')
    .split(',')
    .map((url) => url.trim().replace(/\/$/, ''))
    .filter(Boolean);
}
