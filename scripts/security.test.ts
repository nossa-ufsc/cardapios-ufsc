import { afterEach, describe, expect, it } from 'bun:test';
import { zipSync } from 'fflate';

import { resolverUrl } from '../src/lib/html.js';
import { ehUrlUfscHttps, fetchBinary, fetchHtml, validarUrlUfsc } from '../src/lib/http.js';
import { extrairItensDocx } from '../src/lib/docx.js';
import { extrairTodasPaginas } from '../src/lib/pdf.js';
import { violacoes, LABELS_POR_CAMPUS } from '../src/lib/validate.js';
import { enviarMenuParaConvex } from '../src/lib/convex.js';
import type { Menu, MenuItem } from '../src/lib/types.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env.CONVEX_SITE_URL;
  delete process.env.INGEST_API_KEY;
});

function menuBase(): Menu {
  const labels = LABELS_POR_CAMPUS.florianopolis;
  const datas = ['23/11/2026', '24/11/2026', '25/11/2026', '26/11/2026', '27/11/2026', '28/11/2026', '29/11/2026'];
  const cardapio: MenuItem[] = labels.map((dia, i) => ({
    dia,
    data: datas[i],
    itens: ['Arroz parboilizado', 'Feijão preto', 'Frango assado'],
    pratos: [
      { nome: 'Arroz parboilizado', categoria: 'base' },
      { nome: 'Feijão preto', categoria: 'base' },
      { nome: 'Frango assado', categoria: 'carne' },
    ],
  }));
  return {
    diaInicial: '23/11/2026',
    diaFinal: '29/11/2026',
    cardapio,
    fonteUrl: 'https://siteru.paginas.ufsc.br/files/2026/11/cardapio.pdf',
  };
}

function criarPdfMinimo(numPaginas: number): Uint8Array {
  const objetos: string[] = [];
  objetos.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  const kids = Array.from({ length: numPaginas }, (_, i) => `${3 + i} 0 R`).join(' ');
  objetos.push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${numPaginas} >>\nendobj\n`);
  for (let i = 0; i < numPaginas; i++) {
    objetos.push(`${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n`);
  }

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objetos) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objetos.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

describe('UFSC URL allowlist', () => {
  it('aceita hosts UFSC e promove http para https', () => {
    expect(validarUrlUfsc('https://ru.ufsc.br/ru/')).toBe('https://ru.ufsc.br/ru/');
    expect(validarUrlUfsc('https://ufsc.br/')).toBe('https://ufsc.br/');
    expect(validarUrlUfsc('http://siteru.paginas.ufsc.br/files/cardapio.pdf')).toBe(
      'https://siteru.paginas.ufsc.br/files/cardapio.pdf'
    );
    expect(resolverUrl('/files/cardapio.pdf', 'https://ru.ufsc.br/ru/')).toBe(
      'https://ru.ufsc.br/files/cardapio.pdf'
    );
    expect(ehUrlUfscHttps('https://ara.ufsc.br/ru/')).toBe(true);
    expect(ehUrlUfscHttps('http://ara.ufsc.br/ru/')).toBe(false);
  });

  it('rejeita hosts externos, literais IP, esquemas inválidos, credenciais e portas', () => {
    const invalidas = [
      'https://evil.com/cardapio.pdf',
      'https://evil-ufsc.br/cardapio.pdf',
      'https://ufsc.br.evil.com/cardapio.pdf',
      'http://127.0.0.1/admin',
      'http://169.254.169.254/latest/meta-data/',
      'https://[::1]/cardapio.pdf',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@ru.ufsc.br/ru/',
      'https://ru.ufsc.br:8080/ru/',
    ];
    for (const url of invalidas) {
      expect(() => validarUrlUfsc(url)).toThrow();
      expect(ehUrlUfscHttps(url)).toBe(false);
    }
    expect(() => resolverUrl('https://evil.com/x.pdf', 'https://ru.ufsc.br/ru/')).toThrow();
  });
});

describe('HTTP redirect allowlist e limite de corpo', () => {
  it('bloqueia redirect para host fora da UFSC', async () => {
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })) as unknown as typeof fetch;

    await expect(fetchHtml('https://ru.ufsc.br/ru/')).rejects.toThrow(/allowlist UFSC/i);
  });

  it('bloqueia excesso de hops de redirect', async () => {
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://ru.ufsc.br/loop' },
      })) as unknown as typeof fetch;

    await expect(fetchHtml('https://ru.ufsc.br/ru/')).rejects.toThrow(/Limite de redirects/i);
  });

  it('segue redirects válidos dentro da UFSC', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(null, { status: 301, headers: { location: '/destino' } });
      }
      return new Response('<html>ok</html>', { status: 200 });
    }) as unknown as typeof fetch;

    expect(await fetchHtml('https://ru.ufsc.br/ru/')).toBe('<html>ok</html>');
    expect(calls).toBe(2);
  });

  it('rejeita corpo que excede limite via streaming sem Content-Length', async () => {
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(fetchBinary('https://ru.ufsc.br/cardapio.pdf', 1000)).rejects.toThrow(/excede limite/i);
  });
});

describe('DOCX streaming unzip e proteção contra zip-bomb', () => {
  it('extrai word/document.xml válido ignorando arquivos extras', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>Arroz parboilizado</w:t></w:r></w:p>
        </w:body>
      </w:document>`;
    const docx = zipSync({
      'word/document.xml': new TextEncoder().encode(xml),
      'word/media/lixo.bin': new Uint8Array(100_000),
    });

    const itens = extrairItensDocx(docx, { maxBytes: 10_000 });
    expect(itens).toHaveLength(1);
    expect(itens[0].str).toBe('Arroz parboilizado');
  });

  it('rejeita zip-bomb em word/document.xml ao exceder maxBytes', () => {
    const gigante = new Uint8Array(200_000).fill(0x41); // altamente compressível
    const docx = zipSync({ 'word/document.xml': gigante }, { level: 9 });
    expect(docx.byteLength).toBeLessThan(2_000);
    expect(() => extrairItensDocx(docx, { maxBytes: 16_384 })).toThrow(/excede o limite/i);
  });
});

describe('PDF page cap', () => {
  it('rejeita PDF acima do limite de páginas', async () => {
    const pdf3Paginas = criarPdfMinimo(3);
    const paginas = await extrairTodasPaginas(pdf3Paginas, 3);
    expect(paginas).toHaveLength(3);
    await expect(extrairTodasPaginas(pdf3Paginas, 2)).rejects.toThrow(/excede o limite de 2 páginas/i);
  });
});

describe('validate.ts bounds e URLs', () => {
  it('aceita menu válido com fonteUrl HTTPS UFSC', () => {
    const erros = violacoes(menuBase(), { labels: LABELS_POR_CAMPUS.florianopolis });
    expect(erros).toEqual([]);
  });

  it('rejeita fonteUrl http ou fora da UFSC e url_imagem inválida', () => {
    const m = menuBase();
    m.fonteUrl = 'http://siteru.paginas.ufsc.br/files/cardapio.pdf';
    expect(violacoes(m, { labels: LABELS_POR_CAMPUS.florianopolis }).some((e) => e.includes('fonteUrl'))).toBe(true);

    const blumenauInvalido: Menu = {
      diaInicial: null,
      diaFinal: null,
      cardapio: { url_imagem: 'https://rublumenau.paginas.ufsc.br/files/cardapio.png.html' },
      fonteUrl: 'https://ru.blumenau.ufsc.br/cardapios/',
    };
    expect(violacoes(blumenauInvalido, { labels: [] }).some((e) => e.includes('url_imagem'))).toBe(true);

    const blumenauValido: Menu = {
      diaInicial: null,
      diaFinal: null,
      cardapio: { url_imagem: 'https://rublumenau.paginas.ufsc.br/files/2018/02/cardapio2311.png?v=2' },
      fonteUrl: 'https://ru.blumenau.ufsc.br/cardapios/',
    };
    expect(violacoes(blumenauValido, { labels: [] })).toEqual([]);
  });

  it('rejeita ingredientes > 1000 chars, cafe > 30 ou > 160 chars, itens/pratos > 50 e JSON > 256 KiB', () => {
    const m = menuBase();
    const dias = m.cardapio as MenuItem[];
    dias[0].pratos![0].ingredientes = 'a'.repeat(1001);
    dias[0].cafe = Array.from({ length: 31 }, (_, i) => `Café ${i}`);
    dias[1].cafe = ['x'.repeat(161)];
    dias[2].itens = Array.from({ length: 51 }, (_, i) => `Item ${i}`);
    dias[2].pratos = Array.from({ length: 51 }, (_, i) => ({ nome: `Prato ${i}`, categoria: 'outro' as const }));

    const erros = violacoes(m, { labels: LABELS_POR_CAMPUS.florianopolis });
    expect(erros.some((e) => e.includes('ingredientes gigantes'))).toBe(true);
    expect(erros.some((e) => e.includes('cafe: SEGUNDA-FEIRA tem 31 itens'))).toBe(true);
    expect(erros.some((e) => e.includes('cafe: item gigante'))).toBe(true);
    expect(erros.some((e) => e.includes('tem 51 itens'))).toBe(true);
    expect(erros.some((e) => e.includes('tem 51 pratos'))).toBe(true);

    const grande = menuBase();
    const diasGrande = grande.cardapio as MenuItem[];
    diasGrande[0].pratos = Array.from({ length: 40 }, (_, i) => ({
      nome: `Prato ${i}`,
      categoria: 'outro' as const,
      ingredientes: 'z'.repeat(900),
    }));
    // Duplica em todos os 7 dias para ultrapassar 256 KiB
    for (let i = 1; i < 7; i++) {
      diasGrande[i].pratos = diasGrande[0].pratos.map((p) => ({ ...p }));
    }
    const errosGrande = violacoes(grande, { labels: LABELS_POR_CAMPUS.florianopolis });
    expect(errosGrande.some((e) => e.includes('payload: JSON excede'))).toBe(true);
  });
});

describe('convex.ts hardening', () => {
  it('exige https, usa redirect: error e mascara URLs em logs de erro', async () => {
    const segredo1 = 'https://secret-dev-123.convex.site';
    const segredo2 = 'http://insecure-prod-456.convex.site';
    process.env.CONVEX_SITE_URL = `${segredo1}, ${segredo2}`;
    process.env.INGEST_API_KEY = 'chave-secreta';

    let redirectUsado: RequestRedirect | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      redirectUsado = init?.redirect;
      return new Response('erro interno', { status: 500 });
    }) as unknown as typeof fetch;

    let mensagemErro = '';
    try {
      await enviarMenuParaConvex('florianopolis', menuBase());
    } catch (e) {
      mensagemErro = e instanceof Error ? e.message : String(e);
    }

    expect(redirectUsado).toBe('error');
    expect(mensagemErro).toContain('target #1');
    expect(mensagemErro).toContain('target #2');
    expect(mensagemErro).not.toContain(segredo1);
    expect(mensagemErro).not.toContain(segredo2);
  });
});
