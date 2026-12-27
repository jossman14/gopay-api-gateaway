'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SCHEMA, describe } = require('../src/domain/settings');
const { load } = require('../src/config');
const { updateClient } = require('../src/domain/clients');

test('default di SCHEMA sama dengan yang benar-benar dipakai config', () => {
  const env = Object.fromEntries(Object.entries(SCHEMA).filter(([, m]) => m.default).map(([k, m]) => [k, m.default]));
  assert.deepEqual(load({ DATABASE_URL: 'x', ...env }), load({ DATABASE_URL: 'x' }));
});

test('sakelar yang belum diatur dilaporkan beserta default-nya', async () => {
  const groups = await describe({ query: async () => ({ rows: [] }) }, {});
  const it = groups.flatMap((g) => g.items).find((i) => i.key === 'USE_UNIQUE_AMOUNT');
  assert.equal(it.value, '');
  assert.equal(it.default, 'true');
});

test('callback null mengosongkan, undefined membiarkan', async () => {
  let params;
  const pool = { query: async (_sql, p) => { params = p; return { rows: [{}] }; } };
  await updateClient(pool, 'soal', { callbackUrl: null });
  assert.deepEqual([params[2], params[4]], [null, true]);
  await updateClient(pool, 'soal', { name: 'x' });
  assert.equal(params[4], false);
});
