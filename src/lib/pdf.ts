// Extração de PDF via unpdf (pdf.js). Substitui markitdown (texto) E camelot (tabelas),
// sem nenhuma dependência nativa (ghostscript/opencv). Duas estratégias:
//   - extrairTexto: fluxo de texto linear (Trindade).
//   - extrairColunasPorDia: reconstrói uma tabela semanal agrupando os itens de texto
//     por coluna (posição x) — cada coluna é um dia da semana. Validado nos PDFs reais
//     de Joinville, Curitibanos e Araranguá.

import { extractText, getDocumentProxy } from 'unpdf';

export const MAX_PDF_PAGINAS = 25;

export interface TextItem {
  x: number;
  y: number;
  str: string;
}

async function liberar(pdf: unknown): Promise<void> {
  const doc = pdf as { destroy?: () => Promise<void> | void };
  if (typeof doc?.destroy === 'function') {
    await Promise.resolve(doc.destroy()).catch(() => {});
  }
}

async function carregar(buf: Uint8Array, maxPaginas = MAX_PDF_PAGINAS) {
  // pdf.js "transfere" (desanexa) o ArrayBuffer recebido, então clonamos uma única
  // vez por abertura de documento para preservar o buffer do chamador.
  const pdf = await getDocumentProxy(buf.slice());
  if (pdf.numPages > maxPaginas) {
    await liberar(pdf);
    throw new Error(`PDF excede o limite de ${maxPaginas} páginas (${pdf.numPages}).`);
  }
  return pdf;
}

async function lerItensPagina(pdf: Awaited<ReturnType<typeof getDocumentProxy>>, pagina: number): Promise<TextItem[]> {
  const page = await pdf.getPage(pagina);
  const content = await page.getTextContent();
  const itens: TextItem[] = [];
  for (const item of content.items as any[]) {
    const str = (item.str ?? '').trim();
    if (!str) continue;
    itens.push({ x: Math.round(item.transform[4]), y: Math.round(item.transform[5]), str });
  }
  return itens;
}

/** Texto corrido do PDF inteiro (todas as páginas mescladas). */
export async function extrairTexto(buf: Uint8Array, maxPaginas = MAX_PDF_PAGINAS): Promise<string> {
  const pdf = await carregar(buf, maxPaginas);
  try {
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  } finally {
    await liberar(pdf);
  }
}

/** Itens de texto posicionados de uma página (1-based). */
export async function extrairItens(buf: Uint8Array, pagina: number, maxPaginas = MAX_PDF_PAGINAS): Promise<TextItem[]> {
  const pdf = await carregar(buf, maxPaginas);
  try {
    if (pagina < 1 || pagina > pdf.numPages) {
      throw new Error(`Página ${pagina} fora do intervalo do PDF (1..${pdf.numPages}).`);
    }
    return await lerItensPagina(pdf, pagina);
  } finally {
    await liberar(pdf);
  }
}

/** Extrai todas as páginas em uma única abertura do PDF (sem clonar o buffer a cada página). */
export async function extrairTodasPaginas(buf: Uint8Array, maxPaginas = MAX_PDF_PAGINAS): Promise<TextItem[][]> {
  const pdf = await carregar(buf, maxPaginas);
  try {
    const paginas: TextItem[][] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      paginas.push(await lerItensPagina(pdf, p));
    }
    return paginas;
  } finally {
    await liberar(pdf);
  }
}

export async function numeroDePaginas(buf: Uint8Array, maxPaginas = MAX_PDF_PAGINAS): Promise<number> {
  const pdf = await carregar(buf, maxPaginas);
  try {
    return pdf.numPages;
  } finally {
    await liberar(pdf);
  }
}

/**
 * Agrupa itens de texto em linhas visuais (mesma coordenada y, com tolerância).
 * A comparação é sempre contra a ÂNCORA da linha corrente (o primeiro item dela),
 * não contra o último item — senão baselines em "escada" (y=700,695,690,…) fazem
 * linhas distintas colapsarem em uma só por drift encadeado.
 * Cada linha vem ordenada da esquerda para a direita.
 */
export function agruparEmLinhas(itens: TextItem[], toleranciaY = 6): TextItem[][] {
  const ordenados = [...itens].sort((a, b) => b.y - a.y || a.x - b.x);
  const linhas: TextItem[][] = [];
  let atual: TextItem[] = [];
  let ancoraY: number | null = null;
  for (const it of ordenados) {
    if (ancoraY === null || Math.abs(it.y - ancoraY) <= toleranciaY) {
      if (ancoraY === null) ancoraY = it.y;
      atual.push(it);
    } else {
      linhas.push(ordenarLinha(atual));
      atual = [it];
      ancoraY = it.y;
    }
  }
  if (atual.length) linhas.push(ordenarLinha(atual));
  return linhas;
}

const ordenarLinha = (linha: TextItem[]) => [...linha].sort((a, b) => a.x - b.x);

/**
 * Particiona os itens de texto nas N colunas de dias pelos PONTOS MÉDIOS entre os
 * centros x adjacentes (sem tolerância absoluta — elimina o caso "item exatamente
 * entre duas colunas" e o de célula mais larga que a tolerância). As bordas externas
 * ganham margem simétrica à meia-distância da coluna vizinha; itens fora delas (ou
 * à esquerda de `xMin`) são descartados.
 *
 * Retorna, para cada coluna, os itens ordenados de cima para baixo (tiebreak x).
 */
export function distribuirEmColunas(
  itens: TextItem[],
  centrosX: number[],
  opts: { xMin?: number; alinhamento?: 'centro' | 'esquerda' } = {}
): TextItem[][] {
  const n = centrosX.length;
  const colunas: TextItem[][] = centrosX.map(() => []);
  if (n === 0) return colunas;

  const limites: number[] = [];
  if (opts.alinhamento === 'esquerda') {
    // Texto começa no x do cabeçalho: a coluna i vai de x_i − 6 até x_{i+1} − 6; a
    // última tem a mesma largura da penúltima.
    const larguraUltima = n > 1 ? centrosX[n - 1] - centrosX[n - 2] : 120;
    for (let i = 0; i < n; i++) limites.push(centrosX[i] - 6);
    limites.push(centrosX[n - 1] - 6 + larguraUltima);
  } else {
    // Limites entre colunas; margens externas espelham a meia-distância vizinha.
    const meioEsq = n > 1 ? (centrosX[1] - centrosX[0]) / 2 : 60;
    const meioDir = n > 1 ? (centrosX[n - 1] - centrosX[n - 2]) / 2 : 60;
    limites.push(centrosX[0] - meioEsq);
    for (let i = 0; i < n - 1; i++) limites.push((centrosX[i] + centrosX[i + 1]) / 2);
    limites.push(centrosX[n - 1] + meioDir);
  }

  for (const it of itens) {
    if (opts.xMin !== undefined && it.x < opts.xMin) continue;
    if (it.x < limites[0] || it.x > limites[n]) continue;
    let idx = 0;
    while (idx < n - 1 && it.x >= limites[idx + 1]) idx++;
    colunas[idx].push(it);
  }
  return colunas.map((col) => col.sort((a, b) => b.y - a.y || a.x - b.x));
}

/**
 * Junta itens de uma coluna que estão em linhas visuais consecutivas muito próximas
 * (quebra de linha dentro da mesma célula) em uma única string, preservando o
 * agrupamento lógico. `gap` é a distância vertical máxima para considerar continuação.
 */
export function juntarCelulas(coluna: TextItem[], gap = 12): string[] {
  const celulas: string[] = [];
  let buffer: string[] = [];
  let ultimoY: number | null = null;
  for (const it of coluna) {
    if (ultimoY !== null && ultimoY - it.y <= gap) {
      buffer.push(it.str);
    } else {
      if (buffer.length) celulas.push(buffer.join(' '));
      buffer = [it.str];
    }
    ultimoY = it.y;
  }
  if (buffer.length) celulas.push(buffer.join(' '));
  return celulas;
}

/**
 * Detecta os centros x das colunas a partir de uma linha "cabeçalho" conhecida
 * (a que contém os nomes dos dias). Recebe a linha já agrupada e retorna os x.
 */
export function centrosDeColuna(linhaCabecalho: TextItem[]): number[] {
  return linhaCabecalho.map((it) => it.x);
}
