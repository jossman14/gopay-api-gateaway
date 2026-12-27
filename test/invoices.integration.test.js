'use strict';
/**
 * Uji integrasi terhadap PostgreSQL asli.
 *
 * Invarian uang di sistem ini ditegakkan constraint database, jadi menguji
 * dengan store tiruan tidak membuktikan apa pun. Dilewati bila TEST_DATABASE_URL
 * tidak diisi, supaya `npm test` tetap jalan tanpa database.
 */
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');

const URL = process.env.TEST_DATABASE_URL;
if (!URL) {
  console.log('# TEST_DATABASE_URL kosong — uji integrasi dilewati');
} else {
  const { Pool } = require('pg');
  const { migrate } = require('../src/db/migrate');
  const invoices = require('../src/domain/invoices');
  const clients = require('../src/domain/clients');
  const reports = require('../src/domain/reports');
  const { present } = require('../src/http/routes/v1');
  const { reconcileOnce } = require('../src/domain/reconcile');

  const pool = new Pool({ connectionString: URL });
  const CFG = { useUniqueAmount: true, uniqueMin: 1, uniqueMax: 5 };

  /** Provider tiruan: tidak menyentuh jaringan, tapi bersikap seperti gopay. */
  const fakeGopay = {
    constructor: { id: 'gopay' },
    needsUniqueAmount: true,
    supportsWebhook: false,
    async createCharge({ amount, reference }) {
      return { providerTransactionId: null, qrisPayload: `QRIS:${amount}:${reference}`, status: 'PENDING', raw: {} };
    },
  };

  describe('ledger invoice', () => {
    let client;

    before(async () => {
      await migrate(pool, () => {});
      await pool.query('DELETE FROM provider_transactions');
      await pool.query('DELETE FROM webhook_deliveries');
      await pool.query('DELETE FROM invoices');
      await pool.query("DELETE FROM clients WHERE id LIKE 'test_%'");
      const created = await clients.createClient(pool, { id: 'test_soal', name: 'Soal (uji)' });
      const { rows } = await pool.query('SELECT * FROM clients WHERE id=$1', [created.id]);
      client = rows[0];
    });

    after(async () => {
      await pool.query('DELETE FROM provider_transactions');
      await pool.query('DELETE FROM invoices');
      await pool.query("DELETE FROM clients WHERE id LIKE 'test_%'");
      await pool.end();
    });

    test('membuat invoice memberi kode nominal unik', async () => {
      const { invoice, created } = await invoices.createInvoice(pool, {
        client, orderId: 'ORD-1', amount: 10000, provider: fakeGopay,
        expiryMs: 900_000, unique: CFG,
      });
      assert.ok(created);
      assert.equal(Number(invoice.base_amount), 10000);
      assert.ok(Number(invoice.unique_code) >= 1);
      assert.equal(Number(invoice.payable_amount), 10000 - Number(invoice.unique_code), 'kode unik mengurangi harga');
      const keluar = present(invoice);
      assert.equal(keluar.base_amount + keluar.unique_code, keluar.payable_amount);
    });

    test('kode unik tidak pernah membuat tagihan nol atau minus', async () => {
      const buat = (orderId, amount) => invoices.createInvoice(pool, {
        client, orderId, amount, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
      });
      assert.equal(Number((await buat('KECIL-2', 2)).invoice.payable_amount), 1);
      await assert.rejects(() => buat('KECIL-2B', 2), (e) => e.statusCode === 409);
      await assert.rejects(() => buat('KECIL-1', 1), (e) => e.statusCode === 400);
      await pool.query("DELETE FROM invoices WHERE order_id LIKE 'KECIL-%'");
    });

    test('order_id yang sama bersifat idempoten, bukan tagihan kedua', async () => {
      const a = await invoices.createInvoice(pool, {
        client, orderId: 'ORD-1', amount: 10000, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
      });
      assert.equal(a.created, false);
      const { rows } = await pool.query('SELECT count(*) n FROM invoices WHERE order_id=$1', ['ORD-1']);
      assert.equal(Number(rows[0].n), 1);
    });

    test('nominal yang bentrok dilewati sampai ada yang bebas', async () => {
      // Nominal dasar sama; kode unik harus berbeda dari invoice pertama.
      const { invoice } = await invoices.createInvoice(pool, {
        client, orderId: 'ORD-2', amount: 10000, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
      });
      const { rows } = await pool.query(
        "SELECT payable_amount FROM invoices WHERE status='PENDING' ORDER BY payable_amount"
      );
      const amounts = rows.map((r) => Number(r.payable_amount));
      assert.equal(new Set(amounts).size, amounts.length, 'nominal PENDING harus unik');
      assert.ok(Number(invoice.payable_amount) !== 0);
    });

    test('kehabisan kode unik menghasilkan 409, bukan tagihan ambigu', async () => {
      // uniqueMax=5, dua sudah terpakai; isi sisanya lalu pastikan yang berikutnya gagal.
      for (const id of ['ORD-3', 'ORD-4', 'ORD-5']) {
        await invoices.createInvoice(pool, {
          client, orderId: id, amount: 10000, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
        }).catch(() => {});
      }
      await assert.rejects(
        () => invoices.createInvoice(pool, {
          client, orderId: 'ORD-6', amount: 10000, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
        }),
        (err) => err.statusCode === 409
      );
    });

    test('satu mutasi provider tidak bisa melunasi dua invoice', async () => {
      const { rows } = await pool.query("SELECT * FROM invoices WHERE status='PENDING' ORDER BY created_at LIMIT 2");
      assert.equal(rows.length, 2, 'butuh dua invoice PENDING');
      const tx = { providerTransactionId: 'TX-DOUBLE', amount: Number(rows[0].payable_amount), raw: {} };

      const first = await invoices.markPaid(pool, { invoiceId: rows[0].id, provider: 'gopay', transaction: tx });
      assert.ok(first, 'invoice pertama harus lunas');
      assert.equal(first.status, 'PAID');

      const second = await invoices.markPaid(pool, { invoiceId: rows[1].id, provider: 'gopay', transaction: tx });
      assert.equal(second, null, 'mutasi yang sama TIDAK boleh melunasi invoice kedua');

      const check = await pool.query('SELECT status FROM invoices WHERE id=$1', [rows[1].id]);
      assert.equal(check.rows[0].status, 'PENDING');
    });

    test('invoice yang sudah lunas tidak bisa dilunasi lagi', async () => {
      const { rows } = await pool.query("SELECT * FROM invoices WHERE status='PAID' LIMIT 1");
      const again = await invoices.markPaid(pool, {
        invoiceId: rows[0].id, provider: 'gopay',
        transaction: { providerTransactionId: 'TX-OTHER', amount: 1, raw: {} },
      });
      assert.equal(again, null);
    });

    test('klien lain boleh memakai order_id yang sama', async () => {
      await clients.createClient(pool, { id: 'test_review', name: 'Review (uji)' });
      const { rows } = await pool.query('SELECT * FROM clients WHERE id=$1', ['test_review']);
      const { created } = await invoices.createInvoice(pool, {
        client: rows[0], orderId: 'ORD-1', amount: 77000, provider: fakeGopay,
        expiryMs: 900_000, unique: CFG,
      });
      assert.ok(created, 'order_id hanya unik di dalam satu klien');
    });

    test('laporan pemasukan hanya menghitung yang PAID dan terpisah per klien', async () => {
      const soal = await reports.revenueForClient(pool, 'test_soal');
      assert.equal(soal.paid_count, 1);
      assert.ok(soal.gross_amount < 10000 && soal.gross_amount > 9990, 'harga dikurangi kode unik');
      assert.equal(soal.base_amount + soal.unique_code_total, soal.gross_amount);

      const review = await reports.revenueForClient(pool, 'test_review');
      assert.equal(review.paid_count, 0, 'review belum punya pembayaran lunas');

      const byClient = await reports.revenueByClient(pool);
      const ids = byClient.map((r) => r.client_id);
      assert.ok(ids.includes('test_soal') && ids.includes('test_review'));
    });

    test('invoice kedaluwarsa ditandai EXPIRED dan membebaskan nominalnya', async () => {
      await pool.query("UPDATE invoices SET expires_at = now() - interval '1 minute' WHERE status='PENDING'");
      const n = await invoices.expireOverdue(pool);
      assert.ok(n > 0);
      const { rows } = await pool.query("SELECT count(*) c FROM invoices WHERE status='PENDING'");
      assert.equal(Number(rows[0].c), 0);
    });

    test('kode unik kembali dari awal setelah lunas, dan pembayaran lama tidak melunasi tagihan baru', async () => {
      const buat = async (orderId) => (await invoices.createInvoice(pool, {
        client, orderId, amount: 70000, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
      })).invoice;
      const mutasi = (id, ms) => ({ providerTransactionId: id, amount: 69999, amountScale: 100, settled: true,
        transactionTime: new Date(ms).toISOString(), raw: {} });
      const cocokkan = (list) => reconcileOnce(pool, { constructor: { id: 'gopay' }, listTransactions: async () => list });

      const lama = await buat('RESET-1');
      assert.equal(lama.unique_code, 1);
      assert.equal((await cocokkan([mutasi('TX-R1', Date.now())])).matched, 1);

      const baru = await buat('RESET-2');
      assert.equal(baru.unique_code, 1, 'kode milik tagihan lunas dipakai lagi');

      // Pembeli pertama membayar dua kali sebelum tagihan kedua dibuat.
      const dobel = mutasi('TX-R1-DOBEL', new Date(baru.created_at).getTime() - 5 * 60_000);
      assert.equal((await cocokkan([dobel])).matched, 0, 'uang lama tidak boleh melunasi tagihan baru');
      assert.equal((await cocokkan([dobel, mutasi('TX-R2', Date.now())])).matched, 1);
    });

    describe('pembayaran telat dan pemakaian ulang nominal', () => {
      const buat = async (orderId, amount) => (await invoices.createInvoice(pool, {
        client, orderId, amount, provider: fakeGopay, expiryMs: 900_000, unique: CFG,
      })).invoice;
      const mutasi = (id, inv, ms) => ({ providerTransactionId: id, amount: Number(inv.payable_amount), amountScale: 100,
        settled: true, transactionTime: new Date(ms).toISOString(), raw: {} });
      let ditarik = 0;
      const cocokkan = (list) => reconcileOnce(pool, { constructor: { id: 'gopay' }, listTransactions: async () => { ditarik++; return list; } });
      /** Menggeser umur tagihan: dibuat dan kedaluwarsa sekian menit yang lalu. */
      const tuakan = (inv, dibuat, habis) => pool.query(
        `UPDATE invoices SET created_at = now() - $2 * interval '1 minute', expires_at = now() - $3 * interval '1 minute' WHERE id=$1`,
        [inv.id, dibuat, habis]);
      const status = async (inv) => (await pool.query('SELECT status FROM invoices WHERE id=$1', [inv.id])).rows[0].status;
      const menit = (n) => Date.now() - n * 60_000;

      test('nominal tagihan kedaluwarsa tidak langsung dipakai pembeli lain', async () => {
        const a = await buat('TELAT-A', 80000);
        await tuakan(a, 20, 5);
        const b = await buat('TELAT-B', 80000);
        assert.notEqual(b.payable_amount, a.payable_amount);
        // A membayar QR lamanya setelah tagihan B ada: uangnya milik A.
        assert.equal((await cocokkan([mutasi('TX-TELAT-A', a, Date.now())])).matched, 1);
        assert.equal(await status(a), 'PAID');
        assert.equal(await status(b), 'PENDING');
      });

      test('dibayar di detik terakhir tetap lunas walau baru terbaca setelah kedaluwarsa', async () => {
        const a = await buat('AKHIR', 81000);
        await tuakan(a, 16, 1);
        assert.equal((await cocokkan([mutasi('TX-AKHIR', a, menit(1.1))])).matched, 1);
        assert.equal(await status(a), 'PAID');
        assert.equal((await cocokkan([mutasi('TX-AKHIR', a, menit(1.1))])).matched, 0, 'mutasi yang sama tidak dihitung dua kali');
      });

      test('semua nominal baru dipakai: ambil yang paling lama menganggur, bukan menolak pembeli', async () => {
        const lama = [];
        for (let i = 0; i < 5; i++) lama.push(await buat(`HABIS-${i}`, 82000));
        for (const [i, inv] of lama.entries()) await tuakan(inv, 200, i === 3 ? 180 : 10);
        await invoices.expireOverdue(pool);
        assert.equal((await buat('HABIS-BARU', 82000)).payable_amount, lama[3].payable_amount);
      });

      test('bayar dobel untuk tagihan lunas tidak melunasi tagihan kedaluwarsa bernominal sama', async () => {
        const lama = await buat('DOBEL-1', 83000);
        await tuakan(lama, 26 * 60, 23 * 60);
        await invoices.expireOverdue(pool);
        const baru = await buat('DOBEL-2', 83000);
        await pool.query('UPDATE invoices SET payable_amount=$2 WHERE id=$1', [baru.id, lama.payable_amount]);
        baru.payable_amount = lama.payable_amount;
        assert.equal((await cocokkan([mutasi('TX-D1', baru, Date.now())])).matched, 1);
        assert.equal((await cocokkan([mutasi('TX-D1', baru, Date.now()), mutasi('TX-D2', baru, Date.now())])).matched, 0);
        assert.equal(await status(lama), 'EXPIRED');
      });

      test('tagihan yang dibatalkan tidak dilunasi otomatis, dan nominalnya ikut ditahan', async () => {
        const a = await buat('BATAL-A', 84000);
        await invoices.cancelInvoice(pool, a.id);
        const b = await buat('BATAL-B', 84000);
        assert.notEqual(b.payable_amount, a.payable_amount);
        assert.equal((await cocokkan([mutasi('TX-BATAL', a, Date.now())])).matched, 0);
        assert.equal(await status(a), 'CANCELLED');
      });

      test('mutasi tanpa waktu hanya boleh melunasi tagihan yang masih menunggu', async () => {
        const a = await buat('TANPA-1', 85000);
        const b = await buat('TANPA-2', 85000);
        await tuakan(a, 20, 5);
        const tanpaWaktu = (id, inv) => ({ ...mutasi(id, inv, 0), transactionTime: null });
        assert.equal((await cocokkan([tanpaWaktu('TX-T1', a), tanpaWaktu('TX-T2', b)])).matched, 1);
        assert.equal(await status(a), 'EXPIRED');
        assert.equal(await status(b), 'PAID');
      });

      test('tagihan yang dibuat selama mutasi ditarik tetap diakui sebagai pemiliknya', async () => {
        const a = await buat('SELA-A', 2);
        await tuakan(a, 20, 5);
        let b;
        await reconcileOnce(pool, { constructor: { id: 'gopay' }, listTransactions: async () => {
          b = await buat('SELA-B', 2);
          assert.equal(b.payable_amount, a.payable_amount);
          return [mutasi('TX-SELA', b, Date.now())];
        } });
        assert.equal(await status(b), 'PAID');
        assert.equal(await status(a), 'EXPIRED');
        await assert.rejects(() => invoices.deleteInvoice(pool, b.id), (e) => e.statusCode === 409);
        assert.equal(await invoices.deleteInvoice(pool, a.id), true);
        assert.equal(await invoices.deleteInvoice(pool, a.id), false);
      });

      test('mutasi tidak ditarik bila tidak ada yang menunggu', async () => {
        await pool.query("UPDATE invoices SET status='EXPIRED', expires_at = now() - interval '2 hours' WHERE status IN ('PENDING','EXPIRED')");
        ditarik = 0;
        await cocokkan([]);
        assert.equal(ditarik, 0);
      });
    });
  });
}
