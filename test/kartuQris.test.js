'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const { calculateCRC16, generateDynamicQRIS } = require('../src/lib/qris');
const { kartuPng, kartuSvg, identitas } = require('../src/lib/kartuQris');
const { generateApiKey } = require('../src/domain/clients');
const { buildApp } = require('../src/http/app');

const badan = (nama) => '00020101021126610014COM.GO-JEK.WWW01189360091400000000000210G0000000000303UMI51440014ID.CO.QRIS.WWW0215ID10200000000010303UMI'
  + `5204573453033605802ID59${String(nama.length).padStart(2, '0')}${nama}6008SIDOARJO6304`;
const contoh = (nama = 'Toko Contoh') => generateDynamicQRIS(badan(nama) + calculateCRC16(badan(nama)), 49993, 'UJI');
const pindai = (png) => { const g = PNG.sync.read(png); return jsQR(new Uint8ClampedArray(g.data), g.width, g.height)?.data; };

test('kartu terbaca pemindai dan isinya sama persis dengan payload', () => {
  for (const nama of ['Toko Contoh', 'A & B <Jaya> "Sentosa" 123', 'W'.repeat(25)]) {
    assert.equal(pindai(kartuPng(contoh(nama))), contoh(nama));
  }
});

test('identitas wajib dibaca dari payload', () => {
  assert.deepEqual(identitas(contoh()), { merchant: 'Toko Contoh', nmid: 'ID1020000000001', nns: '93600914' });
  const svg = kartuSvg(contoh('A & B'));
  for (const teks of ['QR Code Standar', 'Pembayaran Nasional', 'A &#38; B', 'NMID: ID1020000000001', 'Dicetak oleh: 93600914']) assert.ok(svg.includes(teks), teks);
});

test('tidak ada gambar sisipan: logo pihak lain dilarang di area QRIS', () => {
  assert.ok(!kartuSvg(contoh()).includes('<image'));
});

test('qris.png butuh kunci API; panduan pembeli terbuka', async (t) => {
  const { key: kunci, hash } = generateApiKey('x');
  const klien = { id: 'x', name: 'X', active: true, api_key_hash: hash };
  const pool = { query: async (q) => ({ rows: /FROM invoices/.test(q) ? [{ id: 'inv_1', client_id: 'x', qris_payload: contoh() }] : [klien] }) };
  const s = buildApp({ pool, runtime: { config: { admin: {} }, registry: { ids: () => [] } }, log() {} }).listen(0);
  t.after(() => s.close());
  const ambil = (jalur, headers) => fetch(`http://127.0.0.1:${s.address().port}${jalur}`, { headers });
  assert.equal((await ambil('/v1/invoices/inv_1/qris.png')).status, 401);
  for (const berkas of ['qris.png', 'qr.png']) {
    const r = await ambil(`/v1/invoices/inv_1/${berkas}`, { 'x-api-key': kunci });
    assert.equal(r.status, 200);
    assert.equal(pindai(Buffer.from(await r.arrayBuffer())), contoh());
  }
  assert.match(await (await ambil('/cara-bayar/')).text(), /<h1>Cara membayar dengan QRIS<\/h1>/);
  assert.match((await ambil('/cara-bayar/metode.svg')).headers.get('content-type'), /svg/);
});
