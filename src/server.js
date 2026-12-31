/**
 * KetabOnline MCP Server v1.2
 * ─────────────────────────────────────────────────────────────────────────────
 * Akses API publik ketabonline.com — perpustakaan digital Islam
 * API Base : https://backend.ketabonline.com/api/v2
 * CDN      : https://s2.ketabonline.com/books
 *
 * Tools:
 *   1. cari_kitab         → cari buku berdasarkan judul/query
 *   2. info_kitab         → metadata lengkap kitab by ID
 *   3. daftar_isi_kitab   → daftar isi/TOC kitab
 *   4. baca_kitab         → baca isi halaman kitab (konversi ke teks bersih)
 *   5. cari_pengarang     → cari pengarang berdasarkan nama
 *   6. info_pengarang     → biografi pengarang by ID
 *   9. kitab_pengarang     → daftar kitab karya seorang pengarang
 *   7. daftar_kategori    → daftar kategori buku
 *   8. info_kategori      → detail kategori by ID
 */

import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getBooks, getBookInfo, getBookContents, getBookIndex, flattenIndex, getAuthors, getAuthorInfo, getCategories, getCategoryInfo, htmlToMarkdown, splitPageFootnotes, removeFootnoteReferences } from 'ketab-online-sdk';
import { z } from 'zod';

const app  = express();
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '2mb' }));

// ─── Helper: strip HTML jadi teks bersih ─────────────────────────────────────
function stripHtml(html = '') {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ─── Helper: format info buku lengkap ────────────────────────────────────────
function formatBookFull(b) {
  const authors  = (b.authors || []).map(a => `${a.name} (ID: ${a.id})`).join(', ') || '—';
  const cats     = (b.categories || []).map(c => `${c.name} (ID: ${c.id})`).join(', ') || '—';
  const parts    = (b.parts || []).map(p => `Juz ${p.name}: ${p.pages} hal (page_id: ${p.page_id})`).join(' | ') || '—';

  return [
    `📖 ${b.title}`,
    `🆔 ID Kitab   : ${b.id}`,
    `✍️  Pengarang  : ${authors}`,
    `🗂️  Kategori   : ${cats}`,
    `📚 Sumber     : ${b.source || '—'}`,
    `📄 Halaman    : ${b.pages_count || '—'} | Juz/Part: ${b.parts_count || '—'}`,
    parts !== '—' ? `📦 Juz Detail : ${parts}` : null,
    b.bibliography ? `📋 Bibliografi: ${b.bibliography}` : null,
    b.description  ? `\n📝 Deskripsi:\n${stripHtml(b.description)}` : null,
    `\n🔗 Baca online: https://ketabonline.com/ar/books/${b.id}`,
    `💡 Tip: Gunakan tool daftar_isi_kitab dan baca_kitab dengan ID ${b.id}`,
  ].filter(Boolean).join('\n');
}

// ─── Cache isi kitab (3 kitab terakhir) ──────────────────────────────────────
const cacheKitab = new Map();

function ambilKitab(id) {
  let hasil = cacheKitab.get(id);
  if (hasil) cacheKitab.delete(id);
  else {
    hasil = getBookContents(id);
    hasil.catch(() => cacheKitab.delete(id));
  }
  cacheKitab.set(id, hasil);
  if (cacheKitab.size > 3) cacheKitab.delete(cacheKitab.keys().next().value);
  return hasil;
}

// ─── Helper: samakan tulisan Arab untuk pencarian ────────────────────────────
function normalisasi(t = '') {
  return t
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

// ─── Helper: bantu pencarian judul ───────────────────────────────────────────
const bersihkan = (t = '') => stripHtml(t.replace(/<\/?em>/g, ''));

function pecahKata(t) {
  return normalisasi(t)
    .split(/[^\p{L}\p{N}]+/u)
    .map(k => (k.length > 4 ? k.replace(/^ال/, '') : k))
    .filter(k => k.length > 1);
}

function barisKitab(b) {
  const pengarang = (b.authors || []).map(a => bersihkan(a.name)).join('، ') || '—';
  const kategori = (b.categories || []).map(c => bersihkan(c.name)).join('، ') || '—';
  return `- [ID ${b.id}] ${bersihkan(b.title)} | ${pengarang} | ${kategori}`;
}

// ─── Factory MCP server ───────────────────────────────────────────────────────
function createMcpServer() {
  const server = new McpServer({ name: 'ketabonline-mcp', version: '1.2.0' });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 1: cari_kitab
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('cari_kitab', {
    description:
      'Cari kitab di ketabonline.com berdasarkan judul Arab. Judul yang paling cocok ditampilkan lebih dulu. ' +
      'Bila tidak ketemu, coba 1-2 kata khas dari judul, atau cari_pengarang lalu kitab_pengarang.',
    inputSchema: z.object({
      query: z.string().min(1).describe('Judul dalam huruf Arab. Contoh: كاشفة السجا | تحفة المريد'),
      limit: z.number().int().min(1).max(20).optional().default(10).describe('Jumlah hasil (default: 10)'),
    }),
  }, async ({ query, limit }) => {
    try {
      const kata = pecahKata(query);
      const books = (await getBooks({ query, scope: 'titles', limit: 50 })) || [];
      const nilai = books
        .map(b => {
          const judul = pecahKata(bersihkan(b.title));
          return { b, cocok: kata.filter(k => judul.includes(k)).length, panjang: judul.length };
        })
        .sort((x, y) => y.cocok - x.cocok || x.panjang - y.panjang);

      const penuh = nilai.filter(n => kata.length > 0 && n.cocok === kata.length);
      const hasil = (penuh.length ? penuh : nilai.filter(n => n.cocok > 0)).slice(0, limit);

      if (hasil.length === 0) {
        return { content: [{ type: 'text', text: `Tidak ada judul yang cocok dengan "${query}". Ini belum berarti kitabnya tidak ada: coba kata lain, atau cari_pengarang lalu kitab_pengarang.` }] };
      }
      const judul = penuh.length ? `Judul yang cocok dengan "${query}":` : `Tidak ada judul yang memuat semua kata "${query}". Yang mendekati:`;
      return { content: [{ type: 'text', text: `${judul}\n${hasil.map(({ b }) => barisKitab(b)).join('\n')}` }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 2: info_kitab
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('info_kitab', {
    description:
      'Ambil metadata lengkap sebuah kitab dari ketabonline.com berdasarkan ID. ' +
      'Mencakup: judul, pengarang, kategori, sumber, jumlah halaman, juz/part, ' +
      'bibliografi, dan deskripsi lengkap. ' +
      'ID kitab didapat dari hasil cari_kitab atau URL ketabonline.com/ar/books/ID.',
    inputSchema: z.object({
      book_id: z.number().int().positive().describe(
        'ID kitab di ketabonline.com. Contoh: 41768, 27018, 67768'
      ),
    }),
  }, async ({ book_id }) => {
    try {
      const b = await getBookInfo(book_id);
      return { content: [{ type: 'text', text: formatBookFull(b) }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 3: daftar_isi_kitab
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('daftar_isi_kitab', {
    description:
      'Cari di daftar isi sebuah kitab. Isi kata_kunci agar hasilnya sedikit dan hemat. ' +
      'Setiap entri punya page_id untuk dipakai di baca_kitab.',
    inputSchema: z.object({
      book_id: z.number().int().positive().describe('ID kitab di ketabonline.com'),
      juz: z.number().int().positive().optional().default(1).describe('Nomor juz/part (default: 1)'),
      kata_kunci: z.string().optional().describe('Saring judul bab, mis. الجائز (harakat dan bentuk hamzah diabaikan)'),
      mulai: z.number().int().positive().optional().default(1).describe('Mulai dari hasil ke-berapa'),
      limit: z.number().int().min(1).max(50).optional().default(25).describe('Jumlah entri (default: 25)'),
    }),
  }, async ({ book_id, juz, kata_kunci, mulai, limit }) => {
    try {
      const index = await getBookIndex(book_id, { part: juz });
      let flat = flattenIndex(index || []);
      if (kata_kunci) flat = flat.filter(e => normalisasi(e.title).includes(normalisasi(kata_kunci)));
      const potongan = flat.slice(mulai - 1, mulai - 1 + limit);

      if (potongan.length === 0) {
        return { content: [{ type: 'text', text: `Tidak ada entri untuk kitab ID ${book_id} juz ${juz}.` }] };
      }

      const baris = potongan.map(e => `- ${e.title} (page_id: ${e.page_id})`).join('\n');
      const akhir = mulai - 1 + potongan.length;
      const lanjut = akhir < flat.length ? `\n\nMasih ada lagi: panggil dengan mulai=${akhir + 1}.` : '';
      return { content: [{ type: 'text', text: `Entri ${mulai}-${akhir} dari ${flat.length}:\n${baris}${lanjut}` }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 4: baca_kitab
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('baca_kitab', {
    description:
      'Baca beberapa halaman kitab. Isi SALAH SATU: page_id (dari daftar_isi_kitab) ' +
      'atau halaman (nomor halaman cetak, dengan juz bila kitab berjilid).',
    inputSchema: z.object({
      book_id: z.number().int().positive().describe('ID kitab di ketabonline.com'),
      page_id: z.number().int().positive().optional().describe('page_id dari daftar_isi_kitab'),
      halaman: z.number().int().positive().optional().describe('Nomor halaman cetak'),
      juz: z.string().optional().describe('Nama juz/part, mis. "1" (dipakai bersama halaman)'),
      jumlah: z.number().int().min(1).max(5).optional().default(2).describe('Jumlah halaman (default: 2)'),
      catatan_kaki: z.boolean().optional().default(false).describe('true = sertakan catatan kaki'),
    }),
  }, async ({ book_id, page_id, halaman, juz, jumlah, catatan_kaki }) => {
    try {
      if (!page_id && !halaman) {
        return { content: [{ type: 'text', text: 'Isi page_id atau halaman.' }] };
      }
      const book  = await ambilKitab(book_id);
      const pages = book.pages || [];

      let mulai;
      if (page_id) {
        mulai = pages.findIndex(p => p.id === page_id);
      } else {
        const cocok = pages
          .map((p, i) => ({ p, i }))
          .filter(({ p }) => p.page === halaman && (!juz || p.part?.name === juz));
        const daftarJuz = [...new Set(cocok.map(({ p }) => p.part?.name))];
        if (daftarJuz.length > 1) {
          return { content: [{ type: 'text', text: `Halaman ${halaman} ada di beberapa juz: ${daftarJuz.join(', ')}. Isi parameter juz.` }] };
        }
        mulai = cocok.length ? cocok[0].i : -1;
      }

      if (mulai < 0) {
        return { content: [{ type: 'text', text: 'Halaman tidak ditemukan. Coba daftar_isi_kitab, atau periksa nomor halaman dan juz.' }] };
      }

      const teks = pages.slice(mulai, mulai + jumlah).map(p => {
        const [body, footer] = splitPageFootnotes(p.content || '');
        const isi = htmlToMarkdown(catatan_kaki ? body : removeFootnoteReferences(body));
        const kaki = catatan_kaki && footer ? `\n\n---\n${stripHtml(footer)}` : '';
        const posisi = [p.part?.name ? `Juz ${p.part.name}` : null, `hal. ${p.page}`, `page_id ${p.id}`].filter(Boolean).join(', ');
        return `[${posisi}]\n${isi}${kaki}`;
      }).join('\n\n');

      return { content: [{ type: 'text', text: `${book.title}\nhttps://ketabonline.com/ar/books/${book_id}\n\n${teks}` }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 5: cari_pengarang
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('cari_pengarang', {
    description:
      'Cari pengarang/ulama di database ketabonline.com berdasarkan nama. ' +
      'Mengembalikan daftar pengarang dengan ID, nama, dan jumlah kitab.',
    inputSchema: z.object({
      query: z.string().describe(
        'Nama pengarang dalam Arab. Contoh: ابن تيمية | النووي | ابن حجر | ابن باز'
      ),
      limit: z.number().int().min(1).max(20).optional().default(10).describe(
        'Jumlah hasil (default: 10)'
      ),
    }),
  }, async ({ query, limit }) => {
    try {
      const authors = await getAuthors({ query, limit });

      if (!authors || authors.length === 0) {
        return { content: [{ type: 'text', text: `Tidak ada pengarang untuk: "${query}"` }] };
      }

      const baris = authors.map((a, i) =>
        `[${i+1}] ✍️  ${bersihkan(a.name)}\n    🆔 ID: ${a.id} | 📚 Jumlah kitab: ${a.books_count || '—'}`
      ).join('\n\n');

      return {
        content: [{
          type: 'text',
          text: `✅ ${authors.length} pengarang ditemukan untuk "${query}":\n\n${baris}\n\n` +
                `💡 Gunakan ID pengarang di tool kitab_pengarang atau info_pengarang.`,
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 6: info_pengarang
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('info_pengarang', {
    description:
      'Ambil biografi lengkap pengarang dari ketabonline.com berdasarkan ID. ' +
      'ID pengarang didapat dari hasil cari_pengarang atau info_kitab.',
    inputSchema: z.object({
      author_id: z.number().int().positive().describe(
        'ID pengarang di ketabonline.com. Contoh: 2 = ابن حزم, 1869 = حمد الحريقي'
      ),
    }),
  }, async ({ author_id }) => {
    try {
      const a = await getAuthorInfo(author_id);
      return {
        content: [{
          type: 'text',
          text: [
            `✍️  ${a.name}`,
            a.long_name && a.long_name !== a.name ? `📛 Nama lengkap: ${a.long_name}` : null,
            `🆔 ID: ${a.id} | 📚 Kitab: ${a.books_count || '—'} | 🌐 Bahasa: ${a.lang || '—'}`,
            a.resume ? `\n📖 Biografi:\n${a.resume}` : null,
            `\n🔗 https://ketabonline.com/ar/authors/${a.id}`,
          ].filter(Boolean).join('\n'),
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 9: kitab_pengarang
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('kitab_pengarang', {
    description: 'Tampilkan daftar kitab karya seorang pengarang. ID pengarang didapat dari cari_pengarang.',
    inputSchema: z.object({
      author_id: z.number().int().positive().describe('ID pengarang. Contoh: 2047 = نووي الجاوي'),
      halaman: z.number().int().positive().optional().default(1).describe('Halaman hasil (default: 1)'),
      limit: z.number().int().min(1).max(50).optional().default(30).describe('Jumlah kitab per halaman (default: 30)'),
    }),
  }, async ({ author_id, halaman, limit }) => {
    try {
      const books = ((await getBooks({ authors: author_id, limit, page: halaman })) || [])
        .filter(b => (b.authors || []).some(a => a.id === author_id));
      if (books.length === 0) {
        return { content: [{ type: 'text', text: `Tidak ada kitab untuk pengarang ID ${author_id} di halaman ${halaman}.` }] };
      }
      const lanjut = books.length === limit ? `\n\nMungkin masih ada: panggil dengan halaman=${halaman + 1}.` : '';
      return { content: [{ type: 'text', text: books.map(barisKitab).join('\n') + lanjut }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 7: daftar_kategori
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('daftar_kategori', {
    description:
      'Tampilkan daftar kategori buku di ketabonline.com. ' +
      'Gunakan ID kategori untuk menyempurnakan pencarian atau melihat kitab per bidang ilmu.',
    inputSchema: z.object({
      query: z.string().optional().describe(
        'Filter nama kategori (opsional). Contoh: فقه | حديث | تفسير'
      ),
      limit: z.number().int().min(1).max(50).optional().default(30).describe(
        'Jumlah kategori (default: 30)'
      ),
    }),
  }, async ({ query, limit }) => {
    try {
      const cats = await getCategories({ query, limit });

      if (!cats || cats.length === 0) {
        return { content: [{ type: 'text', text: 'Tidak ada kategori ditemukan.' }] };
      }

      const baris = cats.map((c, i) =>
        `[${String(i+1).padStart(2)}] 🆔 ${String(c.id).padStart(4)} | ${c.name}` +
        (c.books_count ? ` (${c.books_count} kitab)` : '')
      ).join('\n');

      return {
        content: [{
          type: 'text',
          text: `📚 Kategori ketabonline.com (${cats.length}):\n\n${baris}\n\n` +
                `💡 Gunakan info_kategori dengan ID untuk detail per kategori.`,
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Tool 8: info_kategori
  // ══════════════════════════════════════════════════════════════════════════
  server.registerTool('info_kategori', {
    description:
      'Ambil detail informasi sebuah kategori di ketabonline.com berdasarkan ID.',
    inputSchema: z.object({
      category_id: z.number().int().positive().describe(
        'ID kategori. Contoh: 2 = التفاسير'
      ),
    }),
  }, async ({ category_id }) => {
    try {
      const c = await getCategoryInfo(category_id);
      return {
        content: [{
          type: 'text',
          text: [
            `🗂️  ${c.name}`,
            `🆔 ID: ${c.id} | 📚 Jumlah kitab: ${c.books_count || '—'}`,
            c.parent ? `⬆️  Parent ID: ${c.parent}` : null,
            `🔗 https://ketabonline.com/ar/categories/${c.id}`,
          ].filter(Boolean).join('\n'),
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `❌ Error: ${err.message}` }] };
    }
  });

  return server;
}

// ─── Endpoint MCP (tanpa sesi, aman bila server tidur lalu bangun) ───────────
app.post('/mcp', async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});

const tidakDidukung = (_req, res) => res.status(405).set('Allow', 'POST').end();
app.get('/mcp', tidakDidukung);
app.delete('/mcp', tidakDidukung);

app.get('/', (_req, res) => {
  res.json({
    status:       'ok',
    service:      'KetabOnline MCP Server',
    version:      '1.2.0',
    mcp_endpoint: '/mcp',
    tools: [
      'cari_kitab',
      'info_kitab',
      'daftar_isi_kitab',
      'baca_kitab',
      'cari_pengarang',
      'info_pengarang',
      'kitab_pengarang',
      'daftar_kategori',
      'info_kategori',
    ],
    sumber: 'https://ketabonline.com/ar',
    api:    'https://backend.ketabonline.com/api/v2',
  });
});

app.listen(PORT, () => {
  console.log(`✅ KetabOnline MCP Server v1.2 aktif di port ${PORT}`);
  console.log(`   Endpoint : http://localhost:${PORT}/mcp`);
  console.log(`   Tools    : 9 tools`);
});
