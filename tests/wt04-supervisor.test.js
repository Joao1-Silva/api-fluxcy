'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const bcrypt = require('bcryptjs');
const { createSupervisor } = require('../scripts/create-wt04-supervisor');

test('provisions a non-admin restricted to equipment 14 with a distinct hashed temporary password', async () => {
  const issued = 'test-password-never-used-in-production';
  const row = { username: 'supv_wt04', role: 'supervisor', allowed_equipo_ids: [14], default_equipo_id: 14, password_change_required: 1 };
  const connection = { async execute(sql, args) {
    assert.equal(args[0], row.username);
    if (sql.startsWith('INSERT')) {
      assert.match(sql, /'supervisor', 'WELLTECH', JSON_ARRAY\(14\), 14, 1, 1/);
      assert.equal(await bcrypt.compare(issued, args[2]), true);
      assert.notEqual(args[2], issued);
      return [{ affectedRows: 1 }];
    }
    return [[row]];
  } };
  assert.deepEqual(await createSupervisor(connection, issued), row);
});
