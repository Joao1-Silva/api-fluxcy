'use strict';

// Route-level tests never connect to MySQL or send measurements to production.
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { once } = require('node:events');
const { after, test } = require('node:test');
const mysql = require('mysql2/promise');

const calls = [];
const secondaryColumns = [
  'qm_liq_2', 'total_liq_2', 'densidad_liq_2',
  'temp_liq_2', 'driv_gain_liq_2', 'inv_liq_2',
];
mysql.createPool = () => ({
  async query(sql, params) {
    calls.push({ sql, params });
    if (/SELECT COUNT\(\*\) AS total/.test(sql)) return [[{ total: secondaryColumns.length }]];
    if (/information_schema.COLUMNS/.test(sql)) return [[{ 1: 1 }]];
    if (/INSERT INTO mediciones/i.test(sql)) return [{ affectedRows: params[0].length }];
    return [[]];
  },
  async execute(sql, params) {
    calls.push({ sql, params });
    return [[]];
  },
});

process.env.PORT = '0';
const app = require('../server');
const ready = app.server.listening ? Promise.resolve() : once(app.server, 'listening');
after(() => new Promise((resolve) => app.io.close(resolve)));

async function request(path, options) {
  await ready;
  return fetch(`http://127.0.0.1:${app.server.address().port}${path}`, options);
}

test('history uses a grouped five-minute bucket for both timestamps (MySQL strict mode)', async () => {
  for (const equipoId of [1, 3, 14]) {
    const response = await request(`/fluxcy/api/databasefluxcy?equipo_id=${equipoId}&from=2026-10-01T00:00:00Z&to=2026-10-01T00:05:00Z`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
    const { sql, params } = calls.findLast(({ sql }) => /AS history_rows/.test(sql));
    assert.match(sql, /CAST\(MIN\(reading_epoch\) \* 1000 AS UNSIGNED\) AS time/);
    assert.match(sql, /FROM_UNIXTIME\(MIN\(reading_epoch\)\)/);
    assert.match(sql, /GROUP BY history_bucket, pozo/);
    assert.match(sql, /FLOOR\(UNIX_TIMESTAMP\(.+\) \/ 300\) \* 300 AS history_bucket/);
    assert.equal(params[2], equipoId);
    assert.equal(params[0].toISOString(), '2026-10-01T00:00:00.000Z');
    assert.equal(params[1].toISOString(), '2026-10-01T00:05:00.000Z');
  }
});

test('history rejects missing equipment, invalid dates and reversed intervals without running history SQL', async () => {
  for (const query of [
    'from=2026-10-01',
    'equipo_id=1&from=invalid',
    'equipo_id=1&from=2026-10-02&to=2026-10-01',
  ]) {
    const before = calls.filter(({ sql }) => /AS history_rows/.test(sql)).length;
    const response = await request(`/fluxcy/api/databasefluxcy?${query}`);
    assert.equal(response.status, 400);
    assert.equal(calls.filter(({ sql }) => /AS history_rows/.test(sql)).length, before);
  }
});

test('the HMI legacy payload preserves equipo 1, timestamp, liquid channels and genuine zero readings', async () => {
  const response = await request('/fluxcy/api/datos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      equipo_id: 1, timestamp: '2026-10-01T12:00:00Z', pozo: 'TEST-ONLY',
      qm_liq_1: 400, qm_liq_2: 250, qm_gas_1: 0,
      temp_liq_1: 35, driv_gain_liq_1: 0, densidad_liq_1: 22.4,
    }),
  });
  assert.equal(response.status, 201);
  const { sql, params } = calls.findLast(({ sql }) => /INSERT INTO mediciones/i.test(sql));
  const columns = sql.match(/mediciones\s*\(([^)]+)\)/i)[1].split(',').map((name) => name.trim());
  const row = Object.fromEntries(columns.map((column, index) => [column, params[0][0][index]]));
  assert.equal(row.equipo_id, 1);
  assert.equal(row.pozo, 'TEST-ONLY');
  assert.equal(row.timestamp_hmi.toISOString(), '2026-10-01T12:00:00.000Z');
  assert.equal(row.qm_liq, 400);
  assert.equal(row.qm_liq_2, 250);
  assert.equal(row.qm_gas, 0);
  assert.equal(row.driv_gain_liq, 0);
  assert.equal(row.densidad_liq, 22.4);
  assert.equal(row.pres_f_liq, null);
});

test('persists pozo_1 from the WT-04 IPC as a trimmed well name', async () => {
  const response = await request('/fluxcy/api/datos', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ equipo_id: 14, pozo_1: '  POZO-PRUEBA  ', qm_liq_1: 5 }),
  });
  assert.equal(response.status, 201);
  const { sql, params } = calls.findLast(({ sql }) => /INSERT INTO mediciones/i.test(sql));
  const columns = sql.match(/mediciones\s*\(([^)]+)\)/i)[1].split(',').map((name) => name.trim());
  assert.equal(params[0][0][columns.indexOf('pozo')], 'POZO-PRUEBA');
});

test('raw export requires a dashboard signature scoped to equipo 14, range and expiration', async () => {
  const fetchBefore = global.fetch;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  global.fetch = (input, options) => input === 'https://dashboard.fluxcy.xyz/api/reports/wt04-key'
    ? Promise.resolve(Response.json({ key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }))
    : fetchBefore(input, options);
  try {
    const root = '/fluxcy/api/datos/crudos-wt04';
    const from = '2026-12-11T10:00:00.000Z';
    const to = '2026-12-11T11:00:00.000Z';
    const range = `&from=${from}&to=${to}`;
    const now = Math.floor(Date.now() / 1000);
    function proof(expiry) {
      const payload = Buffer.from(`fluxcy:wt04-raw:v1\n14\n${from}\n${to}\n${expiry}`);
      return { 'x-wt04-export-proof': `${expiry}.${sign(null, payload, privateKey).toString('base64url')}` };
    }
    const headers = proof(now + 30);
    assert.equal((await request(`${root}?equipo_id=14${range}`)).status, 401);
    assert.equal((await request(`${root}?equipo_id=3${range}`, { headers })).status, 403);
    assert.equal((await request(`${root}?equipo_id=14`, { headers })).status, 400);
    assert.equal((await request(`${root}?equipo_id=14${range}`, { headers: proof(now - 1) })).status, 401);
    assert.equal((await request(`${root}?equipo_id=14&from=${from}&to=2026-12-11T12:00:00Z`, { headers })).status, 401);
    const response = await request(`${root}?equipo_id=14${range}`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { rows: [] });
    assert.equal(calls.findLast(({ sql }) => /LIMIT 20001/.test(sql)).params[0], 14);
  } finally { global.fetch = fetchBefore; }
});
