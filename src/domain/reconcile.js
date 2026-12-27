'use strict';

const { markPaid, expireOverdue, listMatchable } = require('./invoices');
const { enqueue } = require('../webhooks/deliver');

/** Toleransi selisih jam server kita dengan jam GoPay. */
const CLOCK_SKEW_MS = 60_000;

/**
 * Selama ini setelah kedaluwarsa, tagihan masih membuat mutasi ditarik. Sesudahnya
 * tidak dipoll khusus, tapi pembayaran telat tetap dicocokkan saat ada tarikan lain.
 */
const LATE_POLL_MS = 60 * 60_000;

/**
 * Worker rekonsiliasi untuk provider tanpa webhook (jalur gopay).
 *
 * Satu worker menarik mutasi untuk SELURUH invoice, bukan satu polling per
 * pembeli. Provider yang mendukung webhook (gobiz, mayar) tidak melewati jalur
 * ini sama sekali — pelunasannya dipush, jadi tidak ada yang perlu dipoll.
 */
async function reconcileOnce(pool, provider, { log = () => {} } = {}) {
  const providerId = provider.constructor.id;
  const stats = { seen: 0, matched: 0, expired: 0, errors: [] };

  stats.expired = await expireOverdue(pool);

  const waiting = (await listMatchable(pool, providerId)).filter((inv) => inv.status === 'PENDING'
    || (inv.status === 'EXPIRED' && inv.expires_at.getTime() > Date.now() - LATE_POLL_MS));
  if (waiting.length === 0) return stats;

  let transactions;
  try {
    transactions = await provider.listTransactions({ limit: 100 });
  } catch (err) {
    // Dicatat, bukan sekadar ditampung. Versi sebelumnya menaruhnya di
    // stats.errors dan mengembalikannya diam-diam, sehingga rekonsiliasi bisa
    // gagal tiap 20 detik tanpa satu baris pun di log — kegagalan senyap pada
    // jalur yang justru menentukan invoice mana yang dianggap lunas.
    stats.errors.push(err.message);
    log(`gagal menarik mutasi (${waiting.length} invoice menunggu): ${err.message}`);
    return stats;
  }
  stats.seen = transactions.length;

  // Dibaca lagi: tagihan yang dibuat selama mutasi ditarik bisa jadi pemilik uangnya.
  const invoices = await listMatchable(pool, providerId);

  // Nominal sama bisa dipakai beberapa tagihan secara bergantian. Pemilik mutasi
  // adalah tagihan terakhir yang sudah ada saat uangnya masuk, apa pun statusnya:
  // bila itu sudah lunas atau dibatalkan, mutasinya bukan untuk tagihan lain.
  const ownerOf = (tx) => {
    const paidAt = Date.parse(tx.transactionTime);
    const sameAmount = invoices.filter((inv) => Number(inv.payable_amount) === tx.amount);
    // ponytail: mutasi tanpa waktu yang terbaca dicocokkan lewat nominal saja, khusus yang masih PENDING.
    if (Number.isNaN(paidAt)) return sameAmount.find((inv) => inv.status === 'PENDING');
    return sameAmount.find((inv) => inv.created_at.getTime() - CLOCK_SKEW_MS <= paidAt);
  };
  const settled = new Set();

  for (const tx of transactions) {
    // Pemeriksaan kedua, terlepas dari filter yang dikirim ke provider.
    // Menggantungkan keselamatan uang pada satu parameter query berarti satu
    // salah ketik cukup untuk melunasi invoice dari transaksi yang dibatalkan.
    if (tx.settled === false) {
      log(`mutasi ${tx.providerTransactionId} dilewati: status ${tx.status}`);
      continue;
    }
    const invoice = ownerOf(tx);
    if (!invoice || settled.has(invoice.id) || !['PENDING', 'EXPIRED'].includes(invoice.status)) continue;

    const paid = await markPaid(pool, {
      invoiceId: invoice.id,
      provider: providerId,
      transaction: tx,
      amountSource: tx.amountScale === 1 ? 'RAW' : 'MINOR_UNIT',
    });
    if (!paid) continue;

    stats.matched++;
    settled.add(invoice.id);
    log(`invoice ${invoice.id} lunas${invoice.status === 'EXPIRED' ? ' (telat)' : ''} oleh mutasi ${tx.providerTransactionId} (Rp${tx.amount})`);

    // Tanpa ini pelunasan berhenti di database dan aplikasi klien tidak pernah
    // tahu. Jalur webhook masuk sudah melakukannya; jalur polling terlewat.
    if (paid.callback_url) {
      try {
        await enqueue(pool, { invoiceId: paid.id, url: paid.callback_url, event: 'invoice.paid' });
      } catch (err) {
        stats.errors.push(`gagal mengantrikan webhook ${paid.id}: ${err.message}`);
        log(`gagal mengantrikan webhook untuk ${paid.id}: ${err.message}`);
      }
    }
  }
  return stats;
}

/** Menjalankan rekonsiliasi berkala; mengembalikan fungsi penghenti. */
function startReconciler(pool, provider, { intervalMs, log = () => {}, onStats = () => {} }) {
  let stopped = false;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const stats = await reconcileOnce(pool, provider, { log });
      onStats(stats);
    } catch (err) {
      log(`rekonsiliasi gagal: ${err.message}`);
    } finally {
      if (!stopped) timer = setTimeout(tick, intervalMs);
    }
  };

  timer = setTimeout(tick, intervalMs);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

module.exports = { reconcileOnce, startReconciler };
