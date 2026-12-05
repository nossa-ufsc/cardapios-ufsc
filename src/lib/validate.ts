// Validação de sanidade do Menu ANTES do upsert. Regra de ouro do pipeline: o dado
// antigo no banco é sempre melhor que dado vazio/corrompido — qualquer parse
// degradado deve FALHAR O JOB ruidosamente, nunca sobrescrever o Supabase.
//
// Usada pelo CLI (pré-upsert) e pelo backtest histórico (scripts/backtest.ts),
// para que produção e teste apliquem exatamente os mesmos invariantes.

import type { Menu, MenuItem } from './types.js';
import { ORDEM_CATEGORIAS } from './categorias.js';
import { ehUrlUfscHttps } from './http.js';

export const MAX_ITENS_POR_DIA = 50;
export const MAX_PRATOS_POR_DIA = 50;
export const MAX_CAFE_POR_DIA = 30;
export const MAX_ITEM_CHARS = 160;
export const MAX_INGREDIENTES_CHARS = 1000;
export const MAX_URL_CHARS = 2048;
export const MAX_MENU_JSON_BYTES = 256 * 1024; // 256 KiB

const RUIDO =
  /cont[ée]m\s+(l[áa]cteos|gl[úu]te[nm]|leite)|nutricionista|CRN\s*\d|sujeito a? ?altera|lista de ingredientes|adição intencional/i;

function ehUrlImagemUfsc(url: string): boolean {
  if (!ehUrlUfscHttps(url) || url.length > MAX_URL_CHARS) return false;
  return /\.(png|jpe?g|webp)$/i.test(new URL(url).pathname);
}

export interface OpcoesValidacao {
  /** Rótulos de dia esperados (ordem Seg→Dom). */
  labels: string[];
  /** Mínimo de dias com itens (semanas de feriado reduzem; default 3). */
  minDiasComItens?: number;
  /**
   * Se informado, exige frescor: hoje deve estar dentro de
   * [diaInicial - 7d, diaFinal + 2d]. Omitir em backtest de PDFs históricos.
   */
  hoje?: Date;
}

function parseData(data: string): Date | null {
  const m = data.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  return isNaN(d.getTime()) ? null : d;
}

/** Retorna a lista de violações (vazia = menu OK). */
export function violacoes(menu: Menu, opts: OpcoesValidacao): string[] {
  const erros: string[] = [];

  const jsonBytes = Buffer.byteLength(JSON.stringify(menu), 'utf8');
  if (jsonBytes > MAX_MENU_JSON_BYTES) {
    erros.push(`payload: JSON excede ${MAX_MENU_JSON_BYTES} bytes (${jsonBytes} bytes)`);
  }

  if (menu.fonteUrl !== undefined) {
    if (typeof menu.fonteUrl !== 'string' || menu.fonteUrl.length > MAX_URL_CHARS || !ehUrlUfscHttps(menu.fonteUrl)) {
      erros.push(`fonteUrl: URL inválida ou fora da allowlist HTTPS UFSC (${String(menu.fonteUrl)})`);
    }
  }

  if (!Array.isArray(menu.cardapio)) {
    // Menu de imagem (Blumenau) valida separadamente.
    const url = (menu.cardapio as { url_imagem?: string })?.url_imagem;
    if (typeof url !== 'string' || !ehUrlImagemUfsc(url)) {
      erros.push(`imagem: url_imagem inválida ou fora da allowlist HTTPS UFSC (${String(url)})`);
    }
    return erros;
  }

  const dias = menu.cardapio as MenuItem[];
  if (dias.length !== 7) erros.push(`estrutura: ${dias.length} dias (esperado 7)`);

  if (dias.length === opts.labels.length) {
    dias.forEach((d, i) => {
      if (d.dia !== opts.labels[i]) erros.push(`rotulo: dia[${i}]="${d.dia}" ≠ "${opts.labels[i]}"`);
    });
  }

  // Todo dia com itens precisa de data válida, e datas devem respeitar a aritmética
  // dos slots (slot i - slot j = i - j dias).
  const datas = dias.map((d) => parseData(d.data));
  let refIdx = -1;
  dias.forEach((d, i) => {
    if (d.itens.length > 0 && !datas[i]) erros.push(`data: ${d.dia} tem itens mas data inválida ("${d.data}")`);
    if (datas[i] && refIdx === -1) refIdx = i;
  });
  if (refIdx === -1) {
    erros.push('data: nenhuma data válida');
  } else {
    dias.forEach((_, i) => {
      if (i === refIdx || !datas[i]) return;
      const diff = Math.round((datas[i]!.getTime() - datas[refIdx]!.getTime()) / 86_400_000);
      if (diff !== i - refIdx) {
        erros.push(`data: slot ${i} (${dias[i].data}) não é ${i - refIdx} dia(s) após slot ${refIdx} (${dias[refIdx].data})`);
      }
    });
  }

  const comItens = dias.filter((d) => d.itens.length > 0).length;
  const minDias = opts.minDiasComItens ?? 3;
  if (comItens < minDias) erros.push(`conteudo: só ${comItens} dias com itens (mínimo ${minDias})`);

  const comData = dias.filter((d) => d.data);
  if (comData.length) {
    if (menu.diaInicial !== comData[0].data) erros.push(`intervalo: diaInicial=${menu.diaInicial} ≠ ${comData[0].data}`);
    if (menu.diaFinal !== comData[comData.length - 1].data)
      erros.push(`intervalo: diaFinal=${menu.diaFinal} ≠ ${comData[comData.length - 1].data}`);
  }

  dias.forEach((d) => {
    if (d.itens.length > MAX_ITENS_POR_DIA) {
      erros.push(`itens: ${d.dia} tem ${d.itens.length} itens (máximo ${MAX_ITENS_POR_DIA})`);
    }
    d.itens.forEach((item) => {
      if (RUIDO.test(item)) erros.push(`ruido: "${item.slice(0, 60)}"`);
      if (item.length > MAX_ITEM_CHARS) erros.push(`item gigante (${item.length} chars): "${item.slice(0, 50)}…"`);
      if (!item.trim()) erros.push(`item vazio em ${d.dia}`);
    });
    if (d.cafe !== undefined) {
      if (!Array.isArray(d.cafe)) {
        erros.push(`cafe: formato inválido em ${d.dia}`);
      } else {
        if (d.cafe.length > MAX_CAFE_POR_DIA) {
          erros.push(`cafe: ${d.dia} tem ${d.cafe.length} itens (máximo ${MAX_CAFE_POR_DIA})`);
        }
        d.cafe.forEach((item) => {
          if (typeof item !== 'string' || !item.trim()) erros.push(`cafe: item vazio em ${d.dia}`);
          else if (item.length > MAX_ITEM_CHARS) erros.push(`cafe: item gigante (${item.length} chars) em ${d.dia}: "${item.slice(0, 50)}…"`);
        });
      }
    }
    // v2 (`pratos`) é opcional, mas quando existe tem de ser coerente com `itens`:
    // é a mesma comida estruturada, não pode vir vazia nem com lixo.
    if (d.pratos) {
      if (d.pratos.length > MAX_PRATOS_POR_DIA) {
        erros.push(`pratos: ${d.dia} tem ${d.pratos.length} pratos (máximo ${MAX_PRATOS_POR_DIA})`);
      }
      if (d.itens.length >= 3 && d.pratos.length < 3) erros.push(`pratos: ${d.dia} tem ${d.itens.length} itens mas só ${d.pratos.length} pratos`);
      if (d.itens.length === 0 && d.pratos.length > 0) erros.push(`pratos: ${d.dia} sem itens mas com pratos`);
      d.pratos.forEach((p) => {
        if (!p.nome?.trim()) erros.push(`pratos: nome vazio em ${d.dia}`);
        if (p.nome.length > MAX_ITEM_CHARS) erros.push(`pratos: nome gigante em ${d.dia}: "${p.nome.slice(0, 50)}…"`);
        if (RUIDO.test(p.nome)) erros.push(`pratos: ruido em ${d.dia}: "${p.nome.slice(0, 60)}"`);
        if (!ORDEM_CATEGORIAS.includes(p.categoria)) erros.push(`pratos: categoria inválida "${p.categoria}" em ${d.dia}`);
        if (p.refeicao && p.refeicao !== 'almoco' && p.refeicao !== 'jantar') erros.push(`pratos: refeicao inválida "${p.refeicao}" em ${d.dia}`);
        if (p.ingredientes !== undefined) {
          if (typeof p.ingredientes !== 'string') {
            erros.push(`pratos: ingredientes inválidos em ${d.dia}`);
          } else if (p.ingredientes.length > MAX_INGREDIENTES_CHARS) {
            erros.push(`pratos: ingredientes gigantes (${p.ingredientes.length} chars) em ${d.dia}: "${p.nome.slice(0, 40)}…"`);
          }
        }
      });
    }
  });

  if (menu.refeicoes && !menu.refeicoes.every((r) => r === 'almoco' || r === 'jantar')) {
    erros.push(`refeicoes inválidas: ${JSON.stringify(menu.refeicoes)}`);
  }

  if (opts.hoje) {
    const ini = menu.diaInicial ? parseData(menu.diaInicial) : null;
    const fim = menu.diaFinal ? parseData(menu.diaFinal) : null;
    const t = opts.hoje.getTime();
    if (ini && t < ini.getTime() - 7 * 86_400_000) erros.push(`frescor: cardápio começa longe no futuro (${menu.diaInicial})`);
    if (fim && t > fim.getTime() + 2 * 86_400_000) erros.push(`frescor: cardápio vencido (diaFinal=${menu.diaFinal})`);
  }

  return erros;
}

/** Lança erro agregado se o menu violar qualquer invariante. */
export function validarMenu(menu: Menu, opts: OpcoesValidacao): void {
  const erros = violacoes(menu, opts);
  if (erros.length) {
    throw new Error(`Menu reprovado na validação (upsert abortado):\n  - ${erros.join('\n  - ')}`);
  }
}

export const LABELS_POR_CAMPUS: Record<string, string[]> = {
  florianopolis: ['SEGUNDA-FEIRA', 'TERÇA-FEIRA', 'QUARTA-FEIRA', 'QUINTA-FEIRA', 'SEXTA-FEIRA', 'SÁBADO', 'DOMINGO'],
  joinville: ['SEGUNDA', 'TERÇA', 'QUARTA', 'QUINTA', 'SEXTA', 'SÁBADO', 'DOMINGO'],
  ararangua: ['SEGUNDA-FEIRA', 'TERÇA-FEIRA', 'QUARTA-FEIRA', 'QUINTA-FEIRA', 'SEXTA-FEIRA', 'SÁBADO', 'DOMINGO'],
  curitibanos: ['Segunda feira', 'Terça feira', 'Quarta feira', 'Quinta feira', 'Sexta feira', 'Sábado', 'Domingo'],
  blumenau: [],
  cca: ['Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo'],
};
