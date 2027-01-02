"""Susun public/cara-bayar/metode.svg dari logo idn-finlogos: python3 scripts/buat-metode.py <folder icons>

Satu berkas supaya tiap aplikasi cukup menyalin satu gambar (CSP mereka menolak gambar dari domain lain).
"""
import re
import sys
from pathlib import Path

LOGO = ["gopay", "ovo", "dana", "shopee-pay", "linkaja", "bca-mobile", "mandiri", "brimo", "wondr-by-bni", "byond-bsi",
        "blu-bca", "jago", "seabank", "jenius", "cimb-niaga"]
KOLOM, LEBAR, TINGGI, JARAK, ISI_L, ISI_T = 5, 112, 64, 8, 80, 36
isi = []
for i, nama in enumerate(LOGO):
    s = (Path(sys.argv[1]) / f"{nama}.svg").read_text()
    for d in set(re.findall(r'\bid="([^"]+)"', s)):  # id harus unik dalam satu berkas
        s = s.replace(f'id="{d}"', f'id="l{i}{d}"').replace(f"url(#{d})", f"url(#l{i}{d})").replace(f'href="#{d}"', f'href="#l{i}{d}"')
    kotak = re.search(r'viewBox="([^"]+)"', s)[1]
    _, _, w, h = map(float, kotak.split())
    k = min(ISI_L / w, (ISI_T + 8 if w / h < 1.5 else ISI_T) / h)
    x, y = i % KOLOM * (LEBAR + JARAK), i // KOLOM * (TINGGI + JARAK)
    atur = re.search(r"<svg[^>]*>", s)[0]
    isi.append(f'<rect x="{x + .5}" y="{y + .5}" width="{LEBAR - 1}" height="{TINGGI - 1}" rx="8" fill="#fff" stroke="#d9d9e0"/>'
               f'<svg x="{x + (LEBAR - w * k) / 2:.1f}" y="{y + (TINGGI - h * k) / 2:.1f}" width="{w * k:.1f}" height="{h * k:.1f}" '
               f'viewBox="{kotak}" fill="none">' + re.sub(r"\s*\n\s*", "", s[s.index(atur) + len(atur):].strip()))
w, h = KOLOM * (LEBAR + JARAK) - JARAK, -(-len(LOGO) // KOLOM) * (TINGGI + JARAK) - JARAK
ke = Path(__file__).parent.parent / "public/cara-bayar/metode.svg"
ke.parent.mkdir(exist_ok=True)
ke.write_text(f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{w}" height="{h}" viewBox="0 0 {w} {h}">'
              "<!-- Logo milik pemegang merek masing-masing. Berkas dari github.com/hafidznoor/idn-finlogos (CC BY-NC 4.0). -->"
              + "".join(isi) + "</svg>\n")
print(w, h, ke.stat().st_size)
