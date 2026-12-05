// Camada de rede com allowlist estrita de hosts UFSC, controle manual de redirects
// (revalidando cada hop contra SSRF) e limite rígido de bytes no corpo das respostas.

import { isIP } from 'node:net';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Sites da UFSC podem ser lentos a partir dos runners do GitHub (EUA) — timeout
// generoso e retry com backoff para absorver instabilidade transitória.
const TIMEOUT_MS = 60_000;
const TENTATIVAS = 3;

export const MAX_REDIRECTS = 5;
export const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_BINARY_BYTES = 15 * 1024 * 1024; // 15 MiB

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class ErroNaoRetentavel extends Error {}

/** Verifica se o hostname pertence estritamente a ufsc.br e não é um literal IP. */
export function ehHostUfsc(hostname: string): boolean {
  const host = hostname.toLowerCase();
  const semColchetes = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (!semColchetes || isIP(semColchetes) !== 0) return false;
  return semColchetes === 'ufsc.br' || semColchetes.endsWith('.ufsc.br');
}

/**
 * Valida uma URL contra a allowlist UFSC (https: ou http: promovido para https:,
 * sem credenciais, sem porta customizada, sem literais IP).
 */
export function validarUrlUfsc(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ErroNaoRetentavel(`URL inválida: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ErroNaoRetentavel(`Esquema de URL não permitido (${parsed.protocol}): ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new ErroNaoRetentavel(`Credenciais em URL não são permitidas: ${rawUrl}`);
  }
  if (parsed.port !== '') {
    throw new ErroNaoRetentavel(`Porta customizada não permitida na URL: ${rawUrl}`);
  }
  if (!ehHostUfsc(parsed.hostname)) {
    throw new ErroNaoRetentavel(`Host fora da allowlist UFSC (${parsed.hostname}): ${rawUrl}`);
  }
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'https:';
  }
  return parsed.toString();
}

/** Valida se a URL já está normalizada em HTTPS para um host UFSC permitido. */
export function ehUrlUfscHttps(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port !== '') return false;
    return ehHostUfsc(parsed.hostname);
  } catch {
    return false;
  }
}

async function request(url: string): Promise<Response> {
  const urlInicial = validarUrlUfsc(url);
  let ultimoErro: unknown;

  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
    try {
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      let atual = urlInicial;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await fetch(atual, {
          headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' },
          redirect: 'manual',
          signal,
        });

        if (REDIRECT_STATUSES.has(res.status)) {
          await res.body?.cancel().catch(() => {});
          if (hop === MAX_REDIRECTS) {
            throw new ErroNaoRetentavel(`Limite de redirects (${MAX_REDIRECTS}) excedido em ${urlInicial}`);
          }
          const location = res.headers.get('location');
          if (!location) {
            throw new ErroNaoRetentavel(`Redirect HTTP ${res.status} sem cabeçalho Location em ${atual}`);
          }
          let destino: string;
          try {
            destino = new URL(location, atual).toString();
          } catch {
            throw new ErroNaoRetentavel(`Location inválido no redirect de ${atual}: ${location}`);
          }
          atual = validarUrlUfsc(destino);
          continue;
        }

        if (res.ok) return res;

        await res.body?.cancel().catch(() => {});
        // 5xx/429 valem retry; 4xx não vai melhorar.
        if (res.status < 500 && res.status !== 429) {
          throw new ErroNaoRetentavel(`GET ${atual} -> HTTP ${res.status}`);
        }
        ultimoErro = new Error(`GET ${atual} -> HTTP ${res.status}`);
        break;
      }
    } catch (e) {
      if (e instanceof ErroNaoRetentavel) throw e;
      ultimoErro = e;
    }

    if (tentativa < TENTATIVAS) {
      console.error(`⚠ Tentativa ${tentativa}/${TENTATIVAS} falhou para ${urlInicial}; aguardando…`);
      await new Promise((r) => setTimeout(r, 5_000 * tentativa));
    }
  }
  throw ultimoErro instanceof Error ? ultimoErro : new Error(String(ultimoErro));
}

async function lerCorpoLimitado(res: Response, maxBytes: number, url: string): Promise<Uint8Array> {
  const contentLength = res.headers.get('content-length');
  if (contentLength !== null) {
    const esperado = Number(contentLength);
    if (Number.isFinite(esperado) && esperado > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new ErroNaoRetentavel(`Resposta excede limite de ${maxBytes} bytes (Content-Length: ${esperado}) em ${url}`);
    }
  }

  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ErroNaoRetentavel(`Resposta excede limite de ${maxBytes} bytes em ${url}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Baixa uma página HTML como texto (fetch já descomprime gzip/br) com limite de bytes. */
export async function fetchHtml(url: string, maxBytes = MAX_HTML_BYTES): Promise<string> {
  const res = await request(url);
  const bytes = await lerCorpoLimitado(res, maxBytes, url);
  return new TextDecoder('utf-8').decode(bytes);
}

/** Baixa um binário (PDF/DOCX) como Uint8Array com limite de bytes. */
export async function fetchBinary(url: string, maxBytes = MAX_BINARY_BYTES): Promise<Uint8Array> {
  const res = await request(url);
  return lerCorpoLimitado(res, maxBytes, url);
}
