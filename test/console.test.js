'use strict';
/**
 * Konsol adalah satu berkas HTML tanpa build step, jadi tidak ada yang
 * menangkap galat sintaks sebelum ia sampai ke browser — halaman akan mati
 * diam-diam. Pemeriksaan ini menggantikan peran itu.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function scriptBody() {
  const m = HTML.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(m, 'blok <script> harus ada');
  return m[1];
}

test('JavaScript konsol bebas galat sintaks', () => {
  assert.doesNotThrow(() => new vm.Script(scriptBody()), 'sintaks JS konsol harus valid');
});

test('tidak ada JSON.stringify di dalam atribut onclick', () => {
  // Nama yang mengandung tanda kutip akan menutup atribut lebih awal sehingga
  // tombol tampak normal tapi tidak melakukan apa pun — kegagalan senyap yang
  // pernah membuat tombol Panduan dan Ubah mati.
  const bad = [...HTML.matchAll(/onclick="[^"]*JSON\.stringify/g)];
  assert.equal(bad.length, 0, 'pakai data-attribute + delegasi, bukan menyisipkan JSON ke onclick');
});

test('nilai dinamis pada atribut value di-escape', () => {
  const raw = [...HTML.matchAll(/value="\$\{(?!esc\()[^}]*\}"/g)].map((m) => m[0]);
  assert.equal(raw.length, 0, `value="\${...}" harus lewat esc(): ${raw.join(', ')}`);
});

test('setiap tombol beraksi punya penanganan', () => {
  const ids = [...HTML.matchAll(/<button[^>]*\sid="([a-zA-Z0-9_]+)"/g)].map((m) => m[1]);
  const js = scriptBody();
  // Tombol type="submit" ditangani lewat onsubmit form-nya, bukan onclick
  // sendiri, jadi bukan berarti tanpa penanganan.
  const submit = new Set(
    [...HTML.matchAll(/<button[^>]*>/g)]
      .map((m) => m[0])
      .filter((tag) => tag.includes('type="submit"'))
      .map((tag) => (tag.match(/\sid="([a-zA-Z0-9_]+)"/) || [])[1])
      .filter(Boolean)
  );
  const tanpaHandler = ids.filter((id) =>
    !submit.has(id) && !js.includes(`$('${id}').onclick`) && !js.includes(`getElementById('${id}')`));
  assert.equal(tanpaHandler.length, 0, `tombol tanpa handler: ${tanpaHandler.join(', ')}`);
});

test('setiap menu sidebar punya section-nya', () => {
  const views = [...HTML.matchAll(/data-v="([a-z]+)"/g)].map((m) => m[1]);
  const sections = [...HTML.matchAll(/data-view="([a-z]+)"/g)].map((m) => m[1]);
  for (const v of views) {
    assert.ok(sections.includes(v), `menu "${v}" tidak punya section data-view`);
  }
});

test('modal dapat digulir dan tidak memotong isi panjang', () => {
  // Tanpa max-height + overflow, panduan panjang terpotong di luar layar tanpa
  // jalan keluar — persis keluhan yang memicu perbaikan ini.
  const css = HTML.slice(HTML.indexOf('<style>'), HTML.indexOf('</style>'));
  assert.match(css, /\.modal \.box\{[^}]*max-height/, 'kotak modal harus punya max-height');
  assert.match(css, /\.modal \.box>\.mbody\{[^}]*overflow-y:\s*auto/, '.mbody harus bisa digulir');
  assert.match(css, /@media\(max-width:560px\)/, 'harus ada penyesuaian layar kecil');
});

test('blok kode digulir mendatar, tidak memaksa halaman melebar', () => {
  const css = HTML.slice(HTML.indexOf('<style>'), HTML.indexOf('</style>'));
  assert.match(css, /\.code pre\{[^}]*overflow-x:\s*auto/);
});

test('setiap data-act punya penanganan di ACTS', () => {
  // Tombol dinamis hidup lewat satu delegasi klik. Aksi tanpa pasangan di ACTS
  // tampak normal tapi tidak melakukan apa pun.
  const js = scriptBody();
  const acts = new Set([...HTML.matchAll(/data-act="([a-z]+)"/g)].map((m) => m[1]));
  assert.ok(acts.size > 0);
  const peta = js.slice(js.indexOf('const ACTS={'), js.indexOf('const clientOf'));
  for (const a of acts) assert.ok(peta.includes(`'${a}':`), `aksi "${a}" tidak ada di ACTS`);
});

test('rahasia webhook ikut ditampilkan saat aplikasi dibuat', () => {
  // Ia hanya dikembalikan sekali. Konsol lama hanya menampilkan kunci API,
  // sehingga aplikasi tidak pernah bisa memverifikasi notifikasi.
  assert.ok(scriptBody().includes('d.webhookSecret'));
});

test('konsol hanya mengirim pengaturan yang diubah', () => {
  // Mengirim semuanya menyimpan sakelar bawaan sebagai "false" dan mematikan
  // nominal unik serta rekonsiliasi.
  assert.match(scriptBody(), /Object\.fromEntries\(changedSettings\(\)/);
});

test('atribut HTML tidak ada yang petik gandanya menggantung', () => {
  // Petik ganda yang lupa ditutup membuat parser menelan sisa markup sebagai
  // nilai atribut: tombolnya hilang dari DOM tanpa satu pun galat. Itu yang
  // pernah membuat semua konfirmasi berbahaya (putar kunci, hapus) mati.
  const stray = [];
  for (const m of HTML.matchAll(/<(?:button|input|select|option|div|a)\b/g)) {
    let quoted = false;
    let i = m.index + 1;
    for (; i < HTML.length; i += 1) {
      const ch = HTML[i];
      if (ch === '"') quoted = !quoted;
      else if (ch === '>' && !quoted) break;
    }
    if (i - m.index > 400) stray.push(HTML.slice(m.index, m.index + 90));
  }
  assert.deepEqual(stray, [], 'tag di atas tidak pernah ditutup — periksa petik gandanya');
});
