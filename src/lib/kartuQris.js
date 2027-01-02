'use strict';

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Resvg } = require('@resvg/resvg-js');
const { parseTLV } = require('./qris');

/**
 * Kartu QRIS "Tampilan Ringkas" menurut Buletin ASPI No. 3/III/2021:
 * https://aspi-indonesia.or.id/files/buletin_QRIS_MPM_00321_rev.pdf
 *
 * Ringkas adalah tampilan untuk tagihan dan layar komputer/tablet. Isinya tetap: logo QRIS dan GPN,
 * nama merchant, NMID, kode QR, kode NNS acquirer. Logo penerbit, acquirer, merchant, atau mitra dilarang
 * di area ini (butir 7), jadi jangan menambahkan logo Nusawangsa atau dompet digital ke sini.
 *
 * ponytail: memakai Figtree, sebab GPN Sans yang diminta buletin tidak dibagikan bebas. Ganti berkas
 * di assets/qris bila fontnya sudah diperoleh dari ASPI.
 */
const ASET = path.join(__dirname, '..', '..', 'assets', 'qris');
const LEBAR = 810;
const TINGGI = 1110;
const SISI_QR = 655;
const TENGAH_QR = 668;
const ZONA_TENANG = 4; // modul kosong wajib di sekeliling QR
const MERAH = '#F5303E'; // sama dengan burung di logo GPN

const LOGO_QRIS = sisip('qris.svg', 58, 62, 214, 79);
const LOGO_GPN = sisip('gpn.svg', 664, 38, 83, 106);
const FONT = ['Figtree-Regular.ttf', 'Figtree-ExtraBold.ttf'].map((f) => path.join(ASET, f));

/** Logo ditempel utuh sebagai SVG bersarang; hanya posisi dan ukurannya yang diganti. */
function sisip(berkas, x, y, w, h) {
  return fs.readFileSync(path.join(ASET, berkas), 'utf8')
    .replace(/<svg[^>]*>/, (t) => `<svg x="${x}" y="${y}" width="${w}" height="${h}" ${t.match(/viewBox="[^"]*"/)[0]}>`);
}

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sub = (isi, tag) => { try { return parseTLV(isi).find((t) => t.tag === tag)?.val; } catch { return undefined; } };

/** Identitas yang wajib tercetak, dibaca dari payload supaya tidak pernah berbeda dari yang dipindai. */
function identitas(payload) {
  const tag = Object.fromEntries(parseTLV(payload).map((t) => [t.tag, t.val]));
  const pan = Object.keys(tag).filter((t) => t >= '26' && t <= '50').map((t) => sub(tag[t], '01')).find((v) => /^9360\d{4}/.test(v || ''));
  return { merchant: tag['59'] || '', nmid: sub(tag['51'] || '', '02') || '', nns: pan ? pan.slice(0, 8) : '' };
}

function kartuSvg(payload) {
  const { merchant, nmid, nns } = identitas(payload);
  const { size, data } = QRCode.create(payload, { errorCorrectionLevel: 'M' }).modules;
  const sel = Math.floor(SISI_QR / size); // bilangan bulat: tepi modul jatuh tepat di piksel
  const sisi = sel * size;
  const x0 = Math.round((LEBAR - sisi) / 2);
  const y0 = Math.round(TENGAH_QR - sisi / 2);
  const tepi = ZONA_TENANG * sel;
  let modul = '';
  for (let i = 0; i < data.length; i++) {
    if (data[i]) modul += `M${x0 + (i % size) * sel} ${y0 + Math.floor(i / size) * sel}h${sel}v${sel}h-${sel}z`;
  }
  const ukuranNama = Math.min(48, Math.floor(690 / (0.6 * Math.max(1, merchant.length))));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${LEBAR}" height="${TINGGI}" viewBox="0 0 ${LEBAR} ${TINGGI}" font-family="Kartu">
<rect width="${LEBAR}" height="${TINGGI}" fill="#fff"/>
<path fill="${MERAH}" d="M0 232 100 324H42V626L0 658zM810 900V1110H560L648 1016H768V934z"/>
<path fill="#fff" d="M${x0 - tepi} ${y0 - tepi}h${sisi + 2 * tepi}v${sisi + 2 * tepi}h-${sisi + 2 * tepi}z"/>
${LOGO_QRIS}<text font-weight="800" font-size="30"><tspan x="282" y="98">QR Code Standar</tspan><tspan x="282" y="132">Pembayaran Nasional</tspan></text>${LOGO_GPN}
<text x="405" y="246" text-anchor="middle" font-size="${ukuranNama}">${esc(merchant)}</text>
${nmid ? `<text x="405" y="290" text-anchor="middle" font-size="31">NMID: ${esc(nmid)}</text>` : ''}
<path shape-rendering="crispEdges" d="${modul}"/>
${nns ? `<text x="${x0}" y="1066" font-size="31">Dicetak oleh: ${nns}</text>` : ''}
<rect x="1" y="1" width="${LEBAR - 2}" height="${TINGGI - 2}" fill="none" stroke="#231f20" stroke-width="2"/></svg>`;
}

const kartuPng = (payload) => new Resvg(kartuSvg(payload), {
  font: { fontFiles: FONT, loadSystemFonts: false, defaultFontFamily: 'Kartu' },
}).render().asPng();

module.exports = { kartuPng, kartuSvg, identitas, LEBAR, TINGGI };
