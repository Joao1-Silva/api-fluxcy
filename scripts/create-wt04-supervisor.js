'use strict';

const { randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');

const USERNAME = 'supv_wt04';

async function createSupervisor(connection, password) {
  const hash = await bcrypt.hash(password, 12);
  await connection.execute(
    `INSERT INTO usuarios
       (username, display_name, password_hash, role, api_profile,
        allowed_equipo_ids, default_equipo_id, password_change_required, active)
     VALUES (?, ?, ?, 'supervisor', 'WELLTECH', JSON_ARRAY(14), 14, 1, 1)`,
    [USERNAME, 'Supervisor WT-04', hash],
  );
  const [rows] = await connection.execute(
    'SELECT username, role, allowed_equipo_ids, default_equipo_id, password_change_required FROM usuarios WHERE username = ?',
    [USERNAME],
  );
  return rows[0];
}

async function main() {
  if (!process.env.DB_HOST || !process.env.DB_USER || !process.env.DB_NAME) {
    throw new Error('Ejecuta el comando en el entorno de la API con DB_HOST, DB_USER y DB_NAME configurados.');
  }
  if (!process.stdout.isTTY) throw new Error('Usa un terminal interactivo privado para recibir la clave una sola vez.');
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME,
  });
  try {
    const password = randomBytes(24).toString('base64url');
    await connection.beginTransaction();
    try {
      const result = await createSupervisor(connection, password);
      if (!result || result.role !== 'supervisor' || result.default_equipo_id !== 14 ||
          JSON.stringify(typeof result.allowed_equipo_ids === 'string' ? JSON.parse(result.allowed_equipo_ids) : result.allowed_equipo_ids) !== '[14]') {
        throw new Error('La cuenta no quedó limitada a WT-04; no se guardó.');
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    }
    console.log(`Usuario: ${USERNAME}\nClave temporal: ${password}\nDebe cambiarla al iniciar sesión.`);
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.code === 'ER_DUP_ENTRY'
      ? `${USERNAME} ya existe: no se modificaron sus permisos ni contraseña.`
      : `No fue posible crear la cuenta: ${error.code || error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createSupervisor };
