// Parsing de HTML com cheerio (substitui BeautifulSoup). Mantém os mesmos
// seletores CSS usados pelos scrapers Python originais.

import * as cheerio from 'cheerio';
import { fetchHtml, validarUrlUfsc } from './http.js';

export async function carregarPagina(url: string): Promise<cheerio.CheerioAPI> {
  const html = await fetchHtml(url);
  return cheerio.load(html);
}

/** Resolve um href/src relativo contra a URL base e valida na allowlist UFSC (HTTPS). */
export function resolverUrl(href: string, base: string): string {
  return validarUrlUfsc(new URL(href, base).toString());
}
