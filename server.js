// server.js.
'use strict';

const express = require('express');
const cors = require('cors');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { verifyWt04ExportProof } = require('./wt04-export-proof');

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 3000;

const API_PREFIX = '/fluxcy';
const VZLA_TZ = 'America/Caracas';
const VZLA_LOCALE = 'es-VE';
const SOCKET_PATH = process.env.SOCKET_IO_PATH || (API_PREFIX + '/socket.io');
const WT04_EXPORT_MAX_HOURS = 25;
const WT04_EXPORT_MAX_ROWS = 50_000;
const parsedQueryTimeOffsetHours = parseInt(process.env.QUERY_TIME_OFFSET_HOURS || '4', 10);
const QUERY_TIME_OFFSET_HOURS = Number.isFinite(parsedQueryTimeOffsetHours) ? parsedQueryTimeOffsetHours : 3;

function parsePositiveInt(rawValue, fallbackValue) {
  const parsed = parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackValue;
}

function parseDateInput(rawValue) {
  if (rawValue === undefined || rawValue === null) return null;
  if (rawValue instanceof Date) {
    return Number.isNaN(rawValue.getTime()) ? null : rawValue;
  }

  const value = String(rawValue).trim();
  if (!value) return null;

  if (/^\d{10,13}$/.test(value)) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      const ms = value.length === 10 ? numeric * 1000 : numeric;
      const fromNumeric = new Date(ms);
      if (!Number.isNaN(fromNumeric.getTime())) return fromNumeric;
    }
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

function resolveOptionalSeriesRange(req, fallbackWindowMs) {
  const hasFrom = req.query.from !== undefined && req.query.from !== null && String(req.query.from).trim() !== '';
  const hasTo = req.query.to !== undefined && req.query.to !== null && String(req.query.to).trim() !== '';

  if (!hasFrom && !hasTo) {
    return { mode: 'latest' };
  }

  const fromTime = hasFrom ? parseDateInput(req.query.from) : new Date(Date.now() - fallbackWindowMs);
  const toTime = hasTo ? parseDateInput(req.query.to) : new Date();

  if (!fromTime || !toTime) {
    return {
      mode: 'error',
      status: 400,
      message: 'Formato de fecha invalido en from/to. Usa ISO8601 o epoch ms.'
    };
  }

  if (fromTime > toTime) {
    return {
      mode: 'error',
      status: 400,
      message: 'El parametro from no puede ser mayor que to.'
    };
  }

  return {
    mode: 'range',
    fromTime,
    toTime,
    diffHours: Math.abs(toTime - fromTime) / 36e5
  };
}

function buildRangeAwareSeriesMeta(options) {
  const range = options.range;
  return {
    tipo: options.tipo,
    descripcion: options.descripcion,
    total: options.total,
    historical: range.mode === 'range',
    desde: range.mode === 'range' ? range.fromTime.toISOString() : null,
    hasta: range.mode === 'range' ? range.toTime.toISOString() : null,
    rango_horas: range.mode === 'range' ? range.diffHours.toFixed(2) : null,
    timezone: options.timezoneLabel
  };
}

async function fetchRangeAwareSeriesRows(options) {
  const range = resolveOptionalSeriesRange(options.req, options.fallbackWindowMs || 3600000);
  if (range.mode === 'error') {
    return { range, rows: null };
  }

  let rows;
  if (range.mode === 'range') {
    const rangeQuery = `
      SELECT
        ${options.selectColumns}
      FROM mediciones
      WHERE ${options.timeConfig.sourceColumn} BETWEEN ? AND ?
        AND equipo_id = ?
      ORDER BY ${options.timeConfig.sourceColumn} ASC
    `;
    const [rangeRows] = await pool.execute(rangeQuery, [range.fromTime, range.toTime, options.equipoId]);
    rows = rangeRows;
  } else {
    const latestQuery = `
      SELECT
        ${options.selectColumns}
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${options.timeConfig.sourceColumn} DESC
      LIMIT 1
    `;
    const [latestRows] = await pool.execute(latestQuery, [options.equipoId]);
    rows = latestRows;
  }

  return { range, rows };
}

function parseSqlDateTime(rawValue) {
  const value = String(rawValue || '').trim();
  const pad2 = (n) => String(n).padStart(2, '0');
  const plainMatch = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/);
  if (plainMatch) {
    const year = Number(plainMatch[1]);
    const month = Number(plainMatch[2]);
    const day = Number(plainMatch[3]);
    const hour = Number(plainMatch[4]);
    const minute = Number(plainMatch[5]);
    const second = Number(plainMatch[6] || '0');

    const localDate = new Date(year, month - 1, day, hour, minute, second);
    const isValidLocalDate =
      localDate.getFullYear() === year &&
      localDate.getMonth() === month - 1 &&
      localDate.getDate() === day &&
      localDate.getHours() === hour &&
      localDate.getMinutes() === minute &&
      localDate.getSeconds() === second;

    if (!isValidLocalDate) return null;

    return {
      date: localDate,
      sql: [
        String(year).padStart(4, '0') + '-' + pad2(month) + '-' + pad2(day),
        pad2(hour) + ':' + pad2(minute) + ':' + pad2(second)
      ].join(' ')
    };
  }

  const parsed = parseDateInput(value);
  if (!parsed) return null;

  return {
    date: parsed,
    sql: [
      String(parsed.getUTCFullYear()).padStart(4, '0') + '-' + pad2(parsed.getUTCMonth() + 1) + '-' + pad2(parsed.getUTCDate()),
      pad2(parsed.getUTCHours()) + ':' + pad2(parsed.getUTCMinutes()) + ':' + pad2(parsed.getUTCSeconds())
    ].join(' ')
  };
}

function readRequiredEquipoId(req, res) {
  const rawValue = req.query.equipo_id;
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    res.status(400).json({ error: 'Falta query param equipo_id' });
    return null;
  }

  const equipoId = parseInt(rawValue, 10);
  if (!Number.isFinite(equipoId) || equipoId <= 0) {
    res.status(400).json({ error: 'equipo_id invalido. Usa un entero positivo.' });
    return null;
  }

  return equipoId;
}

function buildLocalTimeExpr(sourceColumn, targetTimezone, tableAlias) {
  const prefix = tableAlias ? (tableAlias + '.') : '';
  const sourceRef = prefix + sourceColumn;
  let convertedExpr;

  if (targetTimezone === 'America/Caracas') {
    convertedExpr = `COALESCE(CONVERT_TZ(${sourceRef}, '+00:00', 'America/Caracas'), CONVERT_TZ(${sourceRef}, '+00:00', '-04:00'))`;
  } else {
    convertedExpr = `CONVERT_TZ(${sourceRef}, '+00:00', '${targetTimezone}')`;
  }

  if (!Number.isFinite(QUERY_TIME_OFFSET_HOURS) || QUERY_TIME_OFFSET_HOURS === 0) {
    return convertedExpr;
  }

  return `DATE_ADD(${convertedExpr}, INTERVAL ${QUERY_TIME_OFFSET_HOURS} HOUR)`;
}

function buildTimezoneLabel(baseLabel) {
  if (!Number.isFinite(QUERY_TIME_OFFSET_HOURS) || QUERY_TIME_OFFSET_HOURS === 0) {
    return baseLabel;
  }
  const sign = QUERY_TIME_OFFSET_HOURS > 0 ? '+' : '';
  return baseLabel + ' (ajuste ' + sign + QUERY_TIME_OFFSET_HOURS + 'h)';
}

function getEquipoTimeConfig(equipoId) {
  if (equipoId === 1) {
    return {
      sourceColumn: 'timestamp_hmi',
      targetTimezone: '-01:00',
      localExpr: buildLocalTimeExpr('timestamp_hmi', '-01:00'),
      timezoneLabel: buildTimezoneLabel('+00:00 -> -01:00')
    };
  }

  return {
    sourceColumn: 'fecha_creacion',
    targetTimezone: 'America/Caracas',
    localExpr: buildLocalTimeExpr('fecha_creacion', 'America/Caracas'),
    timezoneLabel: buildTimezoneLabel('UTC -> America/Caracas')
  };
}

function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toISOString();
}

const secondaryLiquidColumnNames = [
  'qm_liq_2',
  'total_liq_2',
  'densidad_liq_2',
  'temp_liq_2',
  'driv_gain_liq_2',
  'inv_liq_2'
];

function buildOptionalColumnExpr(hasColumn, expr, alias) {
  return hasColumn ? (expr + ' AS ' + alias) : ('NULL AS ' + alias);
}

function buildCombinedValueExpr(primaryExpr, secondaryExpr) {
  return [
    'CASE',
    '  WHEN ' + primaryExpr + ' IS NULL AND ' + secondaryExpr + ' IS NULL THEN NULL',
    '  ELSE COALESCE(' + primaryExpr + ', 0) + COALESCE(' + secondaryExpr + ', 0)',
    'END'
  ].join(' ');
}

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toFiniteTimeOrOriginal(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : value;
}

function mapTempPayloadRow(row) {
  const tl = toFiniteNumberOrNull(row.temp_liquido);
  const tl2 = toFiniteNumberOrNull(row.temp_liquido_2);
  const tg = toFiniteNumberOrNull(row.temp_gas);

  return {
    time: toFiniteTimeOrOriginal(row.time),
    temp_liquido: tl === null ? null : Number(cToF(tl).toFixed(2)),
    temp_liquido_2: tl2 === null ? null : Number(cToF(tl2).toFixed(2)),
    temp_gas: tg === null ? null : Number(cToF(tg).toFixed(2))
  };
}

function mapDriveGainPayloadRow(row) {
  return {
    time: toFiniteTimeOrOriginal(row.time),
    drive_gain_liquido: toFiniteNumberOrNull(row.drive_gain_liquido),
    drive_gain_liquido_2: toFiniteNumberOrNull(row.drive_gain_liquido_2),
    drive_gain_gas: toFiniteNumberOrNull(row.drive_gain_gas)
  };
}

function readWellNameFromPayload(body) {
  const aliases = ['pozo_1', 'pozo', 'nombre_pozo', 'pozo_nombre', 'nombrePozo', 'well_name', 'wellName'];

  for (const key of aliases) {
    const value = body && body[key];
    if (value === null || value === undefined) continue;

    const normalized = String(value).trim();
    if (normalized) {
      return normalized;
    }
  }

  return '';
}

function sumNullableNumbers() {
  let total = 0;
  let hasValue = false;

  for (let i = 0; i < arguments.length; i += 1) {
    const parsed = toFiniteNumberOrNull(arguments[i]);
    if (parsed === null) continue;
    total += parsed;
    hasValue = true;
  }

  return hasValue ? total : null;
}

const socketTransports = [];
if (process.env.SOCKET_ALLOW_WEBSOCKET !== '0') socketTransports.push('websocket');
if (process.env.SOCKET_ALLOW_POLLING !== '0') socketTransports.push('polling');
if (socketTransports.length === 0) socketTransports.push('polling');

const io = new Server(server, {
  path: SOCKET_PATH,
  transports: socketTransports,
  serveClient: false,
  perMessageDeflate: false,
  allowEIO3: true,
  pingInterval: parsePositiveInt(process.env.SOCKET_PING_INTERVAL, 25000),
  pingTimeout: parsePositiveInt(process.env.SOCKET_PING_TIMEOUT, 30000),
  maxHttpBufferSize: parsePositiveInt(process.env.SOCKET_MAX_HTTP_BUFFER, 1000000),
  cors: {
    origin: process.env.SOCKET_CORS_ORIGIN || '*',
    methods: ['GET', 'POST'],
    credentials: false
  }
});

app.set('trust proxy', 1);
app.disable('x-powered-by');

// Middleware - CORS configurado para permitir cualquier origen
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  credentials: false
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ConfiguraciÃƒÂ³n de MySQL
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'hmi_data',
  port: process.env.DB_PORT || 3306,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function parseAllowedEquipoIds(value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return [];
    }
  }

  if (!Array.isArray(candidate)) return [];
  return [...new Set(candidate.map(Number).filter((item) => Number.isInteger(item) && item > 0))];
}

function toAuthUser(row) {
  return {
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    apiProfile: row.api_profile,
    allowedEquipoIds: parseAllowedEquipoIds(row.allowed_equipo_ids),
    defaultEquipoId: row.default_equipo_id,
    passwordChangeRequired: Boolean(row.password_change_required)
  };
}

let hasFechaCreacionColumnCache = null;
let hasSecondaryLiquidColumnsCache = null;

async function hasFechaCreacionColumn() {
  if (hasFechaCreacionColumnCache !== null) {
    return hasFechaCreacionColumnCache;
  }

  try {
    const query = `
      SELECT 1
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'mediciones'
        AND COLUMN_NAME = 'fecha_creacion'
      LIMIT 1
    `;
    const [rows] = await pool.query(query);
    hasFechaCreacionColumnCache = Array.isArray(rows) && rows.length > 0;
  } catch (error) {
    hasFechaCreacionColumnCache = false;
  }

  return hasFechaCreacionColumnCache;
}

async function hasSecondaryLiquidColumns() {
  if (hasSecondaryLiquidColumnsCache !== null) {
    return hasSecondaryLiquidColumnsCache;
  }

  try {
    const query = `
      SELECT COUNT(*) AS total
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'mediciones'
        AND COLUMN_NAME IN (${secondaryLiquidColumnNames.map((name) => "'" + name + "'").join(', ')})
    `;
    const [rows] = await pool.query(query);
    const total = rows && rows[0] ? Number(rows[0].total) : 0;
    hasSecondaryLiquidColumnsCache = total === secondaryLiquidColumnNames.length;
  } catch (error) {
    hasSecondaryLiquidColumnsCache = false;
  }

  return hasSecondaryLiquidColumnsCache;
}

async function getSafeEquipoTimeConfig(equipoId) {
  if (equipoId === 1) {
    return getEquipoTimeConfig(equipoId);
  }

  const hasFechaCreacion = await hasFechaCreacionColumn();
  if (hasFechaCreacion) {
    return getEquipoTimeConfig(equipoId);
  }

  return {
    sourceColumn: 'timestamp_hmi',
    targetTimezone: 'America/Caracas',
    localExpr: buildLocalTimeExpr('timestamp_hmi', 'America/Caracas'),
    timezoneLabel: buildTimezoneLabel('UTC -> America/Caracas (fallback timestamp_hmi)')
  };
}

// Utilidad para default numÃƒÂ©rico sin usar ?? (compatibilidad amplia)
function defNum(v) {
  return (v === null || v === undefined) ? 0 : v;
}

function sanitizeRoomToken(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
}

function mapMeasurementForRealtime(record) {
  if (!record) return null;

  const qmLiqTotal = sumNullableNumbers(record.qm_liq, record.qm_liq_2);
  const totalLiqTotal = sumNullableNumbers(record.total_liq, record.total_liq_2);
  const invLiqTotal = sumNullableNumbers(record.inv_liq, record.inv_liq_2);

  return {
    timestamp_hmi: toIso(record.timestamp_hmi),
    fecha_creacion: toIso(record.fecha_creacion),
    fecha_local: record.fecha_local || null,
    time_local: (record.time_local === null || record.time_local === undefined) ? null : Number(record.time_local),
    equipo_id: (record.equipo_id === null || record.equipo_id === undefined) ? 0 : record.equipo_id,
    pozo: record.pozo || null,
    qm_liq: record.qm_liq,
    qm_liq_2: (record.qm_liq_2 === undefined) ? null : record.qm_liq_2,
    qm_liq_total: qmLiqTotal,
    qm_gas: record.qm_gas,
    total_liq: record.total_liq,
    total_liq_2: (record.total_liq_2 === undefined) ? null : record.total_liq_2,
    total_liq_total: totalLiqTotal,
    total_gas: record.total_gas,
    densidad_liq: record.densidad_liq,
    densidad_liq_2: (record.densidad_liq_2 === undefined) ? null : record.densidad_liq_2,
    densidad_gas: record.densidad_gas,
    temp_liq: record.temp_liq,
    temp_liq_2: (record.temp_liq_2 === undefined) ? null : record.temp_liq_2,
    temp_gas: record.temp_gas,
    pres_f_liq: record.pres_f_liq,
    pres_f_gas: record.pres_f_gas,
    mA_pres_f_liq: record.mA_pres_f_liq ?? null,
    mA_pres_f_gas: record.mA_pres_f_gas ?? null,
    bsw_lab: record.bsw_lab,
    driv_gain_liq: record.driv_gain_liq,
    driv_gain_liq_2: (record.driv_gain_liq_2 === undefined) ? null : record.driv_gain_liq_2,
    driv_gain_gas: record.driv_gain_gas,
    presion_cabezal: record.presion_cabezal,
    presion_casing: record.presion_casing,
    presion_linea: record.presion_linea,
    presion_macolla: record.presion_macolla,
    inv_liq: record.inv_liq,
    inv_liq_2: (record.inv_liq_2 === undefined) ? null : record.inv_liq_2,
    inv_liq_total: invLiqTotal,
    inv_gas: record.inv_gas,
    diluente: record.diluente
  };
}

function emitRealtimeNewMeasurements(records, insertedRows) {
  if (!Array.isArray(records) || records.length === 0) return;

  const latestRecord = records[records.length - 1];
  const payload = {
    inserted_rows: insertedRows,
    batch_size: records.length,
    server_time: new Date().toISOString(),
    latest: mapMeasurementForRealtime(latestRecord)
  };

  io.emit('realtime:mediciones', payload);

  const pozoToken = sanitizeRoomToken(latestRecord.pozo);
  if (pozoToken) {
    io.to('pozo:' + pozoToken).emit('realtime:mediciones:pozo', payload);
  }
}

io.on('connection', function (socket) {
  socket.emit('realtime:connected', {
    socket_id: socket.id,
    server_time: new Date().toISOString(),
    socket_path: SOCKET_PATH,
    transports: socketTransports
  });

  socket.on('realtime:subscribe', function (payload, ack) {
    const pozoRaw = (typeof payload === 'string')
      ? payload
      : payload && payload.pozo;
    const pozoToken = sanitizeRoomToken(pozoRaw);

    if (!pozoToken) {
      if (typeof ack === 'function') ack({ ok: false, error: 'pozo invalido' });
      return;
    }

    const roomName = 'pozo:' + pozoToken;
    socket.join(roomName);
    if (typeof ack === 'function') ack({ ok: true, room: roomName });
  });

  socket.on('realtime:unsubscribe', function (payload, ack) {
    const pozoRaw = (typeof payload === 'string')
      ? payload
      : payload && payload.pozo;
    const pozoToken = sanitizeRoomToken(pozoRaw);

    if (!pozoToken) {
      if (typeof ack === 'function') ack({ ok: false, error: 'pozo invalido' });
      return;
    }

    const roomName = 'pozo:' + pozoToken;
    socket.leave(roomName);
    if (typeof ack === 'function') ack({ ok: true, room: roomName });
  });
});

app.post(API_PREFIX + '/api/datos', async (req, res) => {
  try {
    let payload = req.body;
    if (!Array.isArray(payload)) payload = [payload];
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const defNum = (v) => v === null || v === undefined || isNaN(parseFloat(v)) ? null : parseFloat(v);
    const defInt = (v, fallback = 0) => {
      const parsed = parseInt(v, 10);
      return Number.isFinite(parsed) ? parsed : fallback;
    };

    const records = payload.map((body) => {
      return {
        timestamp_hmi: body.timestamp ? new Date(body.timestamp) : new Date(),
        equipo_id: defInt(
          body.equipo_id !== undefined ? body.equipo_id : body.Script_BG_device_id,
          0
        ),
        pozo: readWellNameFromPayload(body),
        qm_liq: defNum(body.qm_liq_1),
        qm_liq_2: defNum(body.qm_liq_2),
        qm_gas: defNum(body.qm_gas_1),
        total_liq: defNum(body.total_liq_1),
        total_liq_2: defNum(body.total_liq_2),
        total_gas: defNum(body.total_gas_1),
        densidad_liq: defNum(body.densidad_liq_1),
        densidad_liq_2: defNum(body.densidad_liq_2),
        densidad_gas: defNum(body.densidad_gas_1),
        densidad_lab: defNum(body.densidad_lab_1),
        temp_liq: defNum(body.temp_liq_1),
        temp_liq_2: defNum(body.temp_liq_2),
        temp_gas: defNum(body.temp_gas_1),
        mA_pres_f_liq: defNum(body.mA_pres_f_liq_1),
        pres_f_liq: defNum(body.pres_f_liq_1),
        mA_pres_f_gas: defNum(body.mA_pres_f_gas_1),
        pres_f_gas: defNum(body.pres_f_gas_1),
        driv_gain_liq: defNum(body.driv_gain_liq_1),
        driv_gain_liq_2: defNum(body.driv_gain_liq_2),
        driv_gain_gas: defNum(body.driv_gain_gas_1),
        apr_valv: defNum(body.apr_valv_1),
        sept_valv: defNum(body.sept_valv_1),
        h2o_d: defNum(body.h2o_d_1),       // Nueva
        h2o_f: defNum(body.h2o_f_1),       // Nueva
        bsw_lab: defNum(body.bsw_lab_1),
        presion_cabezal: defNum(body.presion_cabezal_1),
        presion_casing: defNum(body.presion_casing_1),
        presion_linea: defNum(body.presion_linea_1),
        presion_macolla: defNum(body.presion_macolla_1), // Nueva
        inv_liq: defNum(body.inv_liq_1),
        inv_liq_2: defNum(body.inv_liq_2),
        inv_gas: defNum(body.inv_gas_1),
        ivo_liq_kg: defNum(body.ivo_liq_kg_1),
        ivo_gas_kg: defNum(body.ivo_gas_kg_1),
        diluente: defNum(body.diluente_1),
        vdf_vel: defNum(body.vdf_vel_1),   // Nueva
        vdf_tor: defNum(body.vdf_tor_1),   // Nueva
        vdf_amp: defNum(body.vdf_amp_1),   // Nueva
        vdf_cons: defNum(body.vdf_cons_1)  // Nueva
      };
    });

    const insertColumns = [
      'timestamp_hmi', 'equipo_id', 'pozo', 'qm_liq', 'qm_gas', 'total_liq', 'total_gas',
      'densidad_liq', 'densidad_gas', 'densidad_lab', 'temp_liq', 'temp_gas',
      'mA_pres_f_liq', 'pres_f_liq', 'mA_pres_f_gas', 'pres_f_gas',
      'driv_gain_liq', 'driv_gain_gas', 'apr_valv', 'sept_valv',
      'h2o_d', 'h2o_f', 'bsw_lab',
      'presion_cabezal', 'presion_casing', 'presion_linea', 'presion_macolla',
      'inv_liq', 'inv_gas', 'ivo_liq_kg', 'ivo_gas_kg', 'diluente',
      'vdf_vel', 'vdf_tor', 'vdf_amp', 'vdf_cons'
    ];

    if (hasSecondaryLiquid) {
      insertColumns.push(
        'qm_liq_2',
        'total_liq_2',
        'densidad_liq_2',
        'temp_liq_2',
        'driv_gain_liq_2',
        'inv_liq_2'
      );
    }

    const query = `
      INSERT INTO mediciones (
        ${insertColumns.join(', ')}
      ) VALUES ?
    `;

    const values = records.map((r) => {
      const row = [
        r.timestamp_hmi, r.equipo_id, r.pozo, r.qm_liq, r.qm_gas, r.total_liq, r.total_gas,
        r.densidad_liq, r.densidad_gas, r.densidad_lab, r.temp_liq, r.temp_gas,
        r.mA_pres_f_liq, r.pres_f_liq, r.mA_pres_f_gas, r.pres_f_gas,
        r.driv_gain_liq, r.driv_gain_gas, r.apr_valv, r.sept_valv,
        r.h2o_d, r.h2o_f, r.bsw_lab,
        r.presion_cabezal, r.presion_casing, r.presion_linea, r.presion_macolla,
        r.inv_liq, r.inv_gas, r.ivo_liq_kg, r.ivo_gas_kg, r.diluente,
        r.vdf_vel, r.vdf_tor, r.vdf_amp, r.vdf_cons
      ];

      if (hasSecondaryLiquid) {
        row.push(
          r.qm_liq_2,
          r.total_liq_2,
          r.densidad_liq_2,
          r.temp_liq_2,
          r.driv_gain_liq_2,
          r.inv_liq_2
        );
      }

      return row;
    });

    const [result] = await pool.query(query, [values]);
    res.status(201).json({ message: 'Datos HMI almacenados', registros_insertados: result.affectedRows });

    setImmediate(function () {
      try {
        emitRealtimeNewMeasurements(records, result.affectedRows);
      } catch (socketError) {
        console.error('Error emitiendo evento realtime:', socketError);
      }
    });

  } catch (error) {
    console.error('Ã¢ÂÅ’ Error:', error);
    res.status(500).json({ error: 'Error interno' });
  }
});


async function handleDatabaseFluxcy(req, res) {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = await getSafeEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const fromRaw = req.query.from || new Date(Date.now() - 24 * 3600000).toISOString();
    const toRaw = req.query.to || new Date().toISOString();
    const from = parseDateInput(fromRaw);
    const to = parseDateInput(toRaw);

    if (!from || !to) {
      return res.status(400).json({
        error: 'Formato de fecha invalido en from/to. Usa ISO8601 o epoch ms.'
      });
    }

    if (from > to) {
      return res.status(400).json({
        error: 'El parametro from no puede ser mayor que to.'
      });
    }

    const avgQmLiq = 'AVG(qm_liq)';
    const avgQmLiq2 = hasSecondaryLiquid ? 'AVG(qm_liq_2)' : 'NULL';
    const maxTotalLiq = 'MAX(total_liq)';
    const maxTotalLiq2 = hasSecondaryLiquid ? 'MAX(total_liq_2)' : 'NULL';
    const maxInvLiq = 'MAX(inv_liq)';
    const maxInvLiq2 = hasSecondaryLiquid ? 'MAX(inv_liq_2)' : 'NULL';

    // Materialize the five-minute bucket so MySQL 5.7 ONLY_FULL_GROUP_BY
    // accepts both timestamp projections and each well keeps its own series.
    const query = `
      SELECT 
        CAST(MIN(reading_epoch) * 1000 AS UNSIGNED) AS time,
        DATE_FORMAT(FROM_UNIXTIME(MIN(reading_epoch)), '%m-%d %H:%i') AS timestamp_short,
        pozo, 
        AVG(qm_liq) AS qm_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'AVG(qm_liq_2)', 'qm_liq_2')},
        ${buildCombinedValueExpr(avgQmLiq, avgQmLiq2)} AS qm_liq_total,
        AVG(qm_gas) AS qm_gas, 
        MAX(total_liq) AS total_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'MAX(total_liq_2)', 'total_liq_2')},
        ${buildCombinedValueExpr(maxTotalLiq, maxTotalLiq2)} AS total_liq_total,
        MAX(total_gas) AS total_gas, 
        AVG(densidad_liq) AS densidad_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'AVG(densidad_liq_2)', 'densidad_liq_2')},
        AVG(densidad_gas) AS densidad_gas, 
        AVG(densidad_lab) AS densidad_lab,
        AVG(temp_liq) AS temp_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'AVG(temp_liq_2)', 'temp_liq_2')},
        AVG(temp_gas) AS temp_gas, 
        AVG(pres_f_liq) AS pres_f_liq, 
        AVG(pres_f_gas) AS pres_f_gas,
        AVG(mA_pres_f_liq) AS mA_pres_f_liq,
        AVG(mA_pres_f_gas) AS mA_pres_f_gas,
        AVG(driv_gain_liq) AS driv_gain_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'AVG(driv_gain_liq_2)', 'driv_gain_liq_2')},
        AVG(driv_gain_gas) AS driv_gain_gas,
        AVG(apr_valv) AS apr_valv, 
        AVG(sept_valv) AS sept_valv,
        AVG(bsw_lab) AS bsw_lab, 
        AVG(h2o_d) AS h2o_d,
        AVG(h2o_f) AS h2o_f,
        AVG(presion_cabezal) AS presion_cabezal, 
        AVG(presion_casing) AS presion_casing,
        AVG(presion_linea) AS presion_linea, 
        AVG(presion_macolla) AS presion_macolla,
        MAX(inv_liq) AS inv_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'MAX(inv_liq_2)', 'inv_liq_2')},
        ${buildCombinedValueExpr(maxInvLiq, maxInvLiq2)} AS inv_liq_total,
        MAX(inv_liq) AS ivo_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'MAX(inv_liq_2)', 'ivo_liq_2')},
        ${buildCombinedValueExpr(maxInvLiq, maxInvLiq2)} AS ivo_liq_total,
        MAX(inv_gas) AS inv_gas,
        MAX(inv_gas) AS ivo_gas,
        MAX(ivo_liq_kg) AS ivo_liq_kg,
        MAX(ivo_gas_kg) AS ivo_gas_kg,
        AVG(diluente) AS diluente,
        AVG(vdf_vel) AS vdf_vel,
        AVG(vdf_tor) AS vdf_tor,
        AVG(vdf_amp) AS vdf_amp,
        AVG(vdf_cons) AS vdf_cons
      FROM (
        SELECT mediciones.*,
          UNIX_TIMESTAMP(${timeConfig.localExpr}) AS reading_epoch,
          FLOOR(UNIX_TIMESTAMP(${timeConfig.localExpr}) / 300) * 300 AS history_bucket
        FROM mediciones
        WHERE ${timeConfig.sourceColumn} BETWEEN ? AND ?
          AND equipo_id = ?
      ) AS history_rows
      GROUP BY history_bucket, pozo
      ORDER BY time DESC 
      LIMIT 2000
    `;


    const [rows] = await pool.execute(query, [from, to, equipoId]);

    res.status(200).json(rows);

  } catch (error) {
    console.error('Ã¢ÂÅ’ Error en databasefluxcy:', error);
    res.status(500).json({ error: 'Error al obtener datos', details: error.message });
  }
}

app.get(API_PREFIX + '/api/databasefluxcy', handleDatabaseFluxcy);
app.get('/api_aguilera/api/databasefluxcy', handleDatabaseFluxcy);

// Private service-to-service feed for the authenticated dashboard export.
// It never accepts another equipo and never substitutes aggregates for raw rows.
app.get(API_PREFIX + '/api/datos/crudos-wt04', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (readRequiredEquipoId(req, res) !== 14) {
    if (!res.headersSent) res.status(403).json({ error: 'Exportacion exclusiva para WT-04' });
    return;
  }
  const from = parseDateInput(req.query.from);
  const to = parseDateInput(req.query.to);
  if (!from || !to || to <= from || to - from > WT04_EXPORT_MAX_HOURS * 60 * 60_000) {
    return res.status(400).json({ error: `Indica un rango valido de hasta ${WT04_EXPORT_MAX_HOURS} horas` });
  }
  try {
    if (!await verifyWt04ExportProof(req.get('x-wt04-export-proof'), from, to)) {
      return res.status(401).json({ error: 'Exportacion no autorizada' });
    }
  } catch {
    return res.status(503).json({ error: 'No se pudo verificar la autorizacion del dashboard. Intenta nuevamente.' });
  }
  try {
    const [rows] = await pool.execute(
      `SELECT * FROM mediciones WHERE equipo_id = ? AND fecha_creacion BETWEEN ? AND ? ORDER BY fecha_creacion ASC, id ASC LIMIT ${WT04_EXPORT_MAX_ROWS + 1}`,
      [14, from, to],
    );
    if (rows.length > WT04_EXPORT_MAX_ROWS) {
      return res.status(400).json({ error: `Hay mas de ${WT04_EXPORT_MAX_ROWS} lecturas; selecciona un rango mas corto` });
    }
    return res.json({ rows });
  } catch (error) {
    console.error('Error consultando datos crudos WT-04:', error);
    return res.status(500).json({ error: 'No fue posible consultar datos crudos' });
  }
});

app.get(API_PREFIX + '/api/equipos', async (req, res) => {
  try {
    const query = `
      SELECT DISTINCT equipo_id
      FROM mediciones
      WHERE equipo_id IS NOT NULL
      ORDER BY equipo_id ASC
    `;

    const [rows] = await pool.execute(query);
    const data = rows
      .map((row) => Number(row.equipo_id))
      .filter((equipoId) => Number.isInteger(equipoId) && equipoId > 0)
      .map((equipoId) => ({ equipo_id: equipoId }));

    res.status(200).json({
      total: data.length,
      data
    });
  } catch (error) {
    console.error('Error en /api/equipos:', error);
    res.status(500).json({ error: 'Error al obtener equipos', details: error.message });
  }
});


function smoothSeriesByTime(rows, field, windowMs) {
  const result = [];
  const buffer = [];

  for (const row of rows) {
    const t = row.time;
    const v = row[field];

    if (v == null) {
      result.push({ ...row, [field]: null });
      continue;
    }

    buffer.push({ t, v });

    // limpiar ventana
    while (buffer.length && t - buffer[0].t > windowMs) {
      buffer.shift();
    }

    const avg =
      buffer.reduce((sum, x) => sum + x.v, 0) / buffer.length;

    result.push({ ...row, [field]: avg });
  }

  return result;
}


function aggregateProduction(rows, stepMs) {
  const result = [];
  let window = [];
  let windowStart = rows[0].time;

  for (const row of rows) {
    if (window.length === 0) {
      windowStart = row.time;
    }

    window.push(row);

    if (row.time - windowStart >= stepMs) {
      calcularVentana(window, result);

      // Ã°Å¸â€Â Mantener ÃƒÂºltimo punto como inicio de la siguiente ventana
      window = [row];
      windowStart = row.time;
    }
  }

  // Ã¢Å“â€¦ Procesar ÃƒÂºltima ventana pendiente
  if (window.length >= 2) {
    calcularVentana(window, result);
  }

  return result;
}

// Ã°Å¸â€Â§ CÃƒÂ¡lculo seguro de producciÃƒÂ³n
function calcularVentana(window, result) {
  const first = window[0];
  const last = window[window.length - 1];

  const deltaTimeH =
    (last.time - first.time) / 3600000;

  if (deltaTimeH <= 0) return;

  const firstTotalLiq = sumNullableNumbers(first.total_liq, first.total_liq_2);
  const lastTotalLiq = sumNullableNumbers(last.total_liq, last.total_liq_2);
  if (firstTotalLiq === null || lastTotalLiq === null) return;

  const prodLiqH =
    (lastTotalLiq - firstTotalLiq) / deltaTimeH;

  const prodGasH =
    (last.total_gas - first.total_gas) / deltaTimeH;

  result.push({
    time: last.time,
    prod_liq_h: prodLiqH,
    prod_gas_h: prodGasH
  });
}


app.get(API_PREFIX + '/api/produccion', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const from = req.query.from;
    const to = req.query.to;
    let stepMin = parseInt(req.query.stepMin, 10);

    if (![1, 10, 30].includes(stepMin)) stepMin = 1;
    const stepMs = stepMin * 60000;

    const fromTime = from ? new Date(from) : new Date(Date.now() - (24 * 3600000));
    const toTime = to ? new Date(to) : new Date();

    const query = `
      SELECT
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        total_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'total_liq_2', 'total_liq_2')},
        total_gas
      FROM mediciones
      WHERE ${timeConfig.sourceColumn} BETWEEN
        ?
        AND ?
        AND equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} ASC
    `;
    
    const [rows] = await pool.execute(query, [fromTime, toTime, equipoId]);

    if (!rows || rows.length === 0) {
      return res.json({ series: [] });
    }

    const series = [];

    // 1. MAPEAMOS LOS DATOS REALES REGISTRADOS
    // Esto garantiza que si el HMI dice 115 Bls, el grÃƒÂ¡fico muestre 115 Bls.
    rows.forEach(row => {
      const liqAcum1 = toFiniteNumberOrNull(row.total_liq);
      const liqAcum2 = toFiniteNumberOrNull(row.total_liq_2);
      const liqAcumTotal = sumNullableNumbers(liqAcum1, liqAcum2);
      const gasAcum = toFiniteNumberOrNull(row.total_gas);

      series.push({
        time: row.time,
        liq_acum: liqAcumTotal === null ? null : Number(liqAcumTotal.toFixed(2)),
        liq_acum_1: liqAcum1 === null ? null : Number(liqAcum1.toFixed(2)),
        liq_acum_2: liqAcum2 === null ? null : Number(liqAcum2.toFixed(2)),
        gas_acum: gasAcum === null ? null : Number(gasAcum.toFixed(2)),
        tipo: 'real'
      });
    });

    // 2. PROYECCIÃƒâ€œN HACIA EL FUTURO
    // Calculamos la tendencia basada en el ÃƒÂºltimo y primer registro para proyectar
    if (rows.length >= 2) {
      const first = rows[0];
      const last = rows[rows.length - 1];
      
      const deltaMsTotal = last.time - first.time;
      const firstTotalLiq = sumNullableNumbers(first.total_liq, first.total_liq_2);
      const lastTotalLiq = sumNullableNumbers(last.total_liq, last.total_liq_2);
      const firstTotalGas = toFiniteNumberOrNull(first.total_gas);
      const lastTotalGas = toFiniteNumberOrNull(last.total_gas);

      const deltaLiqTotal = (firstTotalLiq === null || lastTotalLiq === null)
        ? null
        : (lastTotalLiq - firstTotalLiq);
      const deltaGasTotal = (firstTotalGas === null || lastTotalGas === null)
        ? null
        : (lastTotalGas - firstTotalGas);

      // Tasa de producciÃƒÂ³n por milisegundo
      const tasaLiqMs = deltaMsTotal > 0 && deltaLiqTotal !== null ? deltaLiqTotal / deltaMsTotal : null;
      const tasaGasMs = deltaMsTotal > 0 && deltaGasTotal !== null ? deltaGasTotal / deltaMsTotal : null;

      let currentLiq = lastTotalLiq;
      let currentGas = lastTotalGas;
      let projTime = last.time + stepMs;

      // Proyectamos desde el ÃƒÂºltimo dato real hasta la hora de corte (toTime)
      while (projTime <= toTime.getTime()) {
        if (currentLiq !== null && tasaLiqMs !== null) {
          currentLiq += (tasaLiqMs * stepMs);
        }
        if (currentGas !== null && tasaGasMs !== null) {
          currentGas += (tasaGasMs * stepMs);
        }

        series.push({
          time: projTime,
          liq_acum: currentLiq === null ? null : Number(currentLiq.toFixed(2)),
          liq_acum_1: null,
          liq_acum_2: null,
          gas_acum: currentGas === null ? null : Number(currentGas.toFixed(2)),
          tipo: 'proyectado'
        });
        projTime += stepMs;
      }
    }

    res.json({ series });

  } catch (error) {
    console.error('Ã¢ÂÅ’ Error:', error);
    res.status(500).json({ error: 'Error en cÃƒÂ¡lculo', message: error.message });
  }
});


async function handleCorridaPozoCsv(req, res) {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = await getSafeEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();
    const localExprSub = buildLocalTimeExpr(timeConfig.sourceColumn, timeConfig.targetTimezone, 'm0');
    const localExprMain = buildLocalTimeExpr(timeConfig.sourceColumn, timeConfig.targetTimezone, 'm');

    const { fechaInicio, fechaFin } = req.query;
    if (!fechaInicio || !fechaFin) return res.status(400).json({ error: 'Faltan fechas' });
    const parsedInicio = parseSqlDateTime(fechaInicio);
    const parsedFin = parseSqlDateTime(fechaFin);

    if (!parsedInicio || !parsedFin) {
      return res.status(400).json({ error: 'Formato de fecha invalido. Usa YYYY-MM-DD HH:mm:ss o ISO8601.' });
    }

    if (parsedInicio.date > parsedFin.date) {
      return res.status(400).json({ error: 'fechaInicio no puede ser mayor a fechaFin' });
    }

    const query = `
      SELECT
        DATE_FORMAT(FROM_UNIXTIME(bucketed.bucket_20min * 1200), '%Y-%m-%d %H:%i:%s') AS fecha_hora,
        COALESCE(MAX(m.inv_liq), 0) AS inv_liq,
        ${hasSecondaryLiquid ? 'COALESCE(MAX(m.inv_liq_2), 0) AS inv_liq_2,' : '0 AS inv_liq_2,'}
        ${hasSecondaryLiquid
          ? buildCombinedValueExpr('MAX(m.inv_liq)', 'MAX(m.inv_liq_2)') + ' AS inv_liq_total,'
          : 'COALESCE(MAX(m.inv_liq), 0) AS inv_liq_total,'}
        COALESCE(MAX(m.inv_gas), 0) AS inv_gas,
        COALESCE(MAX(m.bsw_lab), 0) AS bsw_lab,
        COALESCE(MAX(m.temp_liq), 0) AS temp_liq,
        ${hasSecondaryLiquid ? 'COALESCE(MAX(m.temp_liq_2), 0) AS temp_liq_2,' : '0 AS temp_liq_2,'}
        COALESCE(MAX(m.presion_cabezal), 0) AS presion_cabezal,
        COALESCE(MAX(m.presion_casing), 0) AS presion_casing,
        COALESCE(MAX(m.pres_f_liq), 0) AS pres_f_liq,
        COALESCE(MAX(m.diluente), 0) AS diluente
      FROM (
        SELECT
          FLOOR(UNIX_TIMESTAMP(${localExprSub}) / 1200) AS bucket_20min,
          MAX(m0.${timeConfig.sourceColumn}) AS max_source_time
        FROM mediciones m0
        WHERE ${localExprSub} BETWEEN ? AND ?
          AND m0.equipo_id = ?
        GROUP BY FLOOR(UNIX_TIMESTAMP(${localExprSub}) / 1200)
      ) AS bucketed
      JOIN mediciones m
        ON m.equipo_id = ?
        AND m.${timeConfig.sourceColumn} = bucketed.max_source_time
        AND FLOOR(UNIX_TIMESTAMP(${localExprMain}) / 1200) = bucketed.bucket_20min
      GROUP BY bucketed.bucket_20min
      ORDER BY bucketed.bucket_20min ASC
    `;

    const [rows] = await pool.execute(query, [
      parsedInicio.sql,
      parsedFin.sql,
      equipoId,
      equipoId
    ]);

    if (!rows.length) return res.status(200).send('No hay datos');

    const formatNum = (value) => {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return '0';
      return parsed.toFixed(4);
    };

    const data = rows.map((row) => ({
      fecha_hora: row.fecha_hora,
      inv_liq: formatNum(row.inv_liq),
      inv_liq_2: formatNum(row.inv_liq_2),
      inv_liq_total: formatNum(row.inv_liq_total),
      inv_gas: formatNum(row.inv_gas),
      bsw_lab: formatNum(row.bsw_lab),
      temp_liq: formatNum(row.temp_liq),
      temp_liq_2: formatNum(row.temp_liq_2),
      presion_cabezal: formatNum(row.presion_cabezal),
      presion_casing: formatNum(row.presion_casing),
      pres_f_liq: formatNum(row.pres_f_liq),
      diluente: formatNum(row.diluente)
    }));

    const csvContent = [
      Object.keys(data[0]).join(','),
      ...data.map((d) => Object.values(d).join(','))
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="corrida_pozo_20min.csv"');
    res.send(csvContent);

  } catch (err) {
    console.error('Error en /api/datos/corrida-pozo:', err);
    res.status(500).send('Error al generar CSV de corrida-pozo: ' + err.message);
  }
}

app.get(API_PREFIX + '/api/datos/corrida-pozo', handleCorridaPozoCsv);
app.get('/api_aguilera/api/datos/corrida-pozo', handleCorridaPozoCsv);


app.get(API_PREFIX + '/api/realtime/bootstrap', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);

    const protocolFromProxy = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = protocolFromProxy || req.protocol || 'http';
    const host = req.get('host');
    const baseUrl = protocol + '://' + host;

    let latest = null;
    let latestError = null;

    try {
      const [rows] = await pool.execute(
        `
          SELECT
            *,
            DATE_FORMAT(${timeConfig.localExpr}, '%Y-%m-%d %H:%i:%s') AS fecha_local,
            UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time_local
          FROM mediciones
          WHERE equipo_id = ?
          ORDER BY ${timeConfig.sourceColumn} DESC
          LIMIT 1
        `,
        [equipoId]
      );
      latest = rows.length ? mapMeasurementForRealtime(rows[0]) : null;
    } catch (dbError) {
      latestError = dbError.message;
    }

    res.json({
      status: 'OK',
      server_time: new Date().toISOString(),
      socket: {
        origin: baseUrl,
        path: SOCKET_PATH,
        url: baseUrl + SOCKET_PATH,
        transports: socketTransports,
        events: {
          connected: 'realtime:connected',
          subscribe: 'realtime:subscribe',
          unsubscribe: 'realtime:unsubscribe',
          stream_all: 'realtime:mediciones',
          stream_pozo: 'realtime:mediciones:pozo'
        }
      },
      latest,
      latest_error: latestError
    });

  } catch (error) {
    console.error('Error en /api/realtime/bootstrap:', error);
    res.status(500).json({
      error: 'Error interno al generar bootstrap realtime',
      details: error.message
    });
  }
});




// Health check
app.post(API_PREFIX + '/api/auth/login', async function (req, res) {
  const username = normalizeUsername(req.body && req.body.username);
  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';

  if (!username || !password || username.length > 80 || password.length > 200) {
    res.status(400).json({ message: 'Credenciales invalidas.' });
    return;
  }

  try {
    const [rows] = await pool.execute(
      `SELECT username, password_hash, display_name, role, api_profile,
              allowed_equipo_ids, default_equipo_id, password_change_required
       FROM usuarios
       WHERE username = ? AND active = 1
       LIMIT 1`,
      [username]
    );
    const userRow = rows[0];
    const validPassword = userRow ? await bcrypt.compare(password, userRow.password_hash) : false;

    if (!userRow || !validPassword) {
      res.status(401).json({ message: 'Credenciales invalidas.' });
      return;
    }

    await pool.execute('UPDATE usuarios SET last_login_at = CURRENT_TIMESTAMP WHERE username = ?', [username]);
    res.json({ ok: true, user: toAuthUser(userRow) });
  } catch (error) {
    console.error('Error al autenticar usuario:', error);
    res.status(500).json({ message: 'No fue posible autenticar al usuario.' });
  }
});

app.post(API_PREFIX + '/api/auth/change-password', async function (req, res) {
  const username = normalizeUsername(req.body && req.body.username);
  const currentPassword = req.body && typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = req.body && typeof req.body.newPassword === 'string' ? req.body.newPassword : '';

  if (!username || !currentPassword || newPassword.length < 8 || newPassword.length > 200) {
    res.status(400).json({ message: 'La nueva clave debe tener entre 8 y 200 caracteres.' });
    return;
  }

  if (currentPassword === newPassword) {
    res.status(400).json({ message: 'La nueva clave debe ser distinta a la actual.' });
    return;
  }

  try {
    const [rows] = await pool.execute(
      `SELECT username, password_hash, display_name, role, api_profile,
              allowed_equipo_ids, default_equipo_id, password_change_required
       FROM usuarios
       WHERE username = ? AND active = 1
       LIMIT 1`,
      [username]
    );
    const userRow = rows[0];
    const validPassword = userRow ? await bcrypt.compare(currentPassword, userRow.password_hash) : false;

    if (!userRow || !validPassword) {
      res.status(401).json({ message: 'La clave actual es incorrecta.' });
      return;
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await pool.execute(
      `UPDATE usuarios
       SET password_hash = ?, password_change_required = 0, password_changed_at = CURRENT_TIMESTAMP
       WHERE username = ?`,
      [passwordHash, username]
    );

    userRow.password_change_required = 0;
    res.json({ ok: true, user: toAuthUser(userRow) });
  } catch (error) {
    console.error('Error al cambiar clave:', error);
    res.status(500).json({ message: 'No fue posible actualizar la clave.' });
  }
});

app.get(API_PREFIX + '/health', function (req, res) {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Status para Lua
app.get(API_PREFIX + '/api/status', function (req, res) {
  res.json({ message: 'API OK' });
});

app.get(API_PREFIX + '/api/realtime/status', function (req, res) {
  res.json({
    status: 'OK',
    socket_path: SOCKET_PATH,
    transports: socketTransports,
    clients: io.engine.clientsCount
  });
});

// ÃƒÅ¡ltimo registro (en vivo)
app.get(API_PREFIX + '/api/datos/ultimo', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);

    const exec = await pool.execute(`
      SELECT
        *,
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time_local
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `, [equipoId]);
    const rows = exec[0];
    if (!rows.length) {
      res.status(404).json({ message: 'Sin datos' });
      return;
    }
    res.json(rows[0]);
  } catch (error) {
    console.error('Error al consultar ÃƒÂºltimo dato:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Test database connection endpoint
app.get(API_PREFIX + '/api/test-db', async (req, res) => {
  const acceptsHtml = req.headers.accept && req.headers.accept.indexOf('text/html') !== -1;

  try {
    const exec = await pool.execute("SELECT NOW() as 'current_time'");
    const result = exec[0];

    if (acceptsHtml) {
      res.send(
        '<html>' +
          '<head>' +
            '<title>Database Test</title>' +
            '<style>' +
              'body { font-family: Arial, sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background-color: #f0f0f0; }' +
              '.message { padding: 20px; border-radius: 10px; text-align: center; font-size: 24px; font-weight: bold; }' +
              '.success { background-color: #d4edda; color: #155724; border: 2px solid #c3e6cb; }' +
              '.time { font-size: 16px; margin-top: 10px; font-weight: normal; }' +
            '</style>' +
          '</head>' +
          '<body>' +
            '<div class="message success">' +
              'Ã¢Å“â€¦ Database connected successfully' +
              '<div class="time">Connected at: ' + result[0].current_time + '</div>' +
            '</div>' +
          '</body>' +
        '</html>'
      );
    } else {
      res.json({
        status: 'Database connected successfully',
        time: result[0].current_time
      });
    }
  } catch (error) {
    console.error('Database connection error:', error);

    if (acceptsHtml) {
      res.status(500).send(
        '<html>' +
          '<head>' +
            '<title>Database Test</title>' +
            '<style>' +
              'body { font-family: Arial, sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background-color: #f0f0f0; }' +
              '.message { padding: 20px; border-radius: 10px; text-align: center; font-size: 24px; font-weight: bold; }' +
              '.error { background-color: #f8d7da; color: #721c24; border: 2px solid #f5c6cb; }' +
              '.details { font-size: 16px; margin-top: 10px; font-weight: normal; }' +
            '</style>' +
          '</head>' +
          '<body>' +
            '<div class="message error">' +
              'Ã¢ÂÅ’ Database connection failed' +
              '<div class="details">Error: ' + error.message + '</div>' +
            '</div>' +
          '</body>' +
        '</html>'
      );
    } else {
      res.status(500).json({
        error: 'Database connection failed',
        details: error.message
      });
    }
  }
});


// ================================================
// Ã°Å¸â€Â¹ FunciÃƒÂ³n de suavizado EMA para mÃƒÂºltiples columnas
function smoothEMA2(series, keys, alpha = 0.2) {
  // Inicializamos el valor previo para cada key
  const prevValues = {};
  keys.forEach(key => {
    prevValues[key] = series[0][key];
  });

  return series.map((row, i) => {
    if (i === 0) return {...row}; // primer valor sin cambio
    const newRow = {...row};
    keys.forEach(key => {
      newRow[key] = alpha * row[key] + (1 - alpha) * prevValues[key];
      prevValues[key] = newRow[key];
    });
    return newRow;
  });
}


// Ã¢Å“â€¦ Endpoint con LÃƒÂ³gica de Suavizado y Filtro de Outliers - Sin LÃƒÂ­mite
app.get(API_PREFIX + '/api/qm', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const from = req.query.from;
    const to = req.query.to;
    // Se elimina el uso de maxRows

    // ParÃƒÂ¡metros de suavizado
    const smooth = req.query.smooth === '1';
    const alpha = parseFloat(req.query.alpha || '0.05'); 

    const fromTime = from ? new Date(from) : new Date(Date.now() - 3600000);
    const toTime = to ? new Date(to) : new Date();

    // Query modificada: Se eliminÃƒÂ³ LIMIT y el parÃƒÂ¡metro ? correspondiente
    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        qm_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'qm_liq_2', 'qm_liq_2')},
        ${hasSecondaryLiquid
          ? buildCombinedValueExpr('qm_liq', 'qm_liq_2') + ' AS qm_liq_total,'
          : 'qm_liq AS qm_liq_total,'}
        qm_gas
      FROM mediciones
      WHERE ${timeConfig.sourceColumn} BETWEEN ? AND ?
        AND equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} ASC
    `;

    // EjecuciÃƒÂ³n de la consulta sin el parÃƒÂ¡metro maxRows
    const [rows] = await pool.execute(query, [fromTime, toTime, equipoId]);

    let series = rows;

    // Ã°Å¸â€Â¥ LÃƒÂ³gica de suavizado (se mantiene igual, pero procesa todas las filas)
    if (smooth && series.length > 0) {
      const keys = ['qm_liq', 'qm_liq_2', 'qm_liq_total', 'qm_gas'];
      let lastValidValues = {};
      
      keys.forEach(key => {
        const initialValue = toFiniteNumberOrNull(series[0][key]);
        lastValidValues[key] = initialValue === null ? null : Math.max(0, initialValue);
      });

      series = series.map((row) => {
        const nextRow = { ...row };

        keys.forEach(key => {
          let currentValue = toFiniteNumberOrNull(row[key]);

          if (currentValue !== null && currentValue < 0) {
            currentValue = null;
          }

          if (currentValue === null) {
            if (lastValidValues[key] === null) {
              nextRow[key] = null;
              return;
            }
            currentValue = lastValidValues[key];
          }

          const previousValue = lastValidValues[key] === null ? currentValue : lastValidValues[key];
          const smoothedValue = (currentValue * alpha) + (previousValue * (1 - alpha));
          lastValidValues[key] = smoothedValue;
          nextRow[key] = Math.round(smoothedValue * 10000) / 10000;
        });
        return nextRow;
      });
    }

    res.json({
      meta: {
        smooth,
        alpha: smooth ? alpha : null,
        total_records: series.length,
        timezone: timeConfig.timezoneLabel
      },
      series
    });

  } catch (error) {
    console.error('Ã¢ÂÅ’ Error en /api/qm:', error);
    res.status(500).json({
      error: 'Error interno al consultar qm',
      details: error.message
    });
  }
});


// Ã¢Å“â€¦ Endpoint optimizado para Grafana Infinity - Densidad (Sin lÃƒÂ­mite)
app.get(API_PREFIX + '/api/rho', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const from = req.query.from;
    const to = req.query.to;

    // Convertir a Date vÃƒÂ¡lidas
    const fromTime = from ? new Date(from) : new Date(Date.now() - 3600000);
    const toTime = to ? new Date(to) : new Date();

    const diffHours = Math.abs(toTime - fromTime) / 36e5;

    const columns = `
      UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
      DATE_FORMAT(${timeConfig.localExpr}, '%Y-%m-%dT%H:%i:%sZ') AS fecha_creacion_iso,
      densidad_liq AS rho_liq,
      ${buildOptionalColumnExpr(hasSecondaryLiquid, 'densidad_liq_2', 'rho_liq_2')},
      densidad_gas AS rho_gas
    `;

    // Se eliminÃƒÂ³ 'LIMIT ?' para traer todos los registros del rango
    const query = `
      SELECT ${columns}
      FROM mediciones
      WHERE ${timeConfig.sourceColumn} BETWEEN ? AND ?
        AND equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} ASC
    `;

    // Se ejecuta la consulta solo con los parÃƒÂ¡metros de tiempo
    const [rows] = await pool.execute(query, [fromTime, toTime, equipoId]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        rango_horas: diffHours.toFixed(2),
        total: rows.length,
        desde: fromTime.toISOString(),
        hasta: toTime.toISOString(),
        timezone: timeConfig.timezoneLabel
      },
      series: rows
    });

  } catch (error) {
    console.error('Error en /api/rho:', error);
    res.status(500).json({
      error: 'Error interno al consultar rho',
      details: error.message
    });
  }
});


// Endpoint optimizado para Grafana Infinity - clockmeter
app.get(API_PREFIX + '/api/total', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        total_liq AS totalliq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'total_liq_2', 'totalliq2')},
        ${hasSecondaryLiquid
          ? buildCombinedValueExpr('total_liq', 'total_liq_2') + ' AS totalliq_total,'
          : 'total_liq AS totalliq_total,'}
        total_gas AS totalgas,
        inv_liq AS vliq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'inv_liq_2', 'vliq2')},
        ${hasSecondaryLiquid
          ? buildCombinedValueExpr('inv_liq', 'inv_liq_2') + ' AS vliq_total,'
          : 'inv_liq AS vliq_total,'}
        inv_gas AS vgas
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `;

    const [rows] = await pool.execute(query, [equipoId]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        tipo: 'clockmeter',
        total: rows.length,
        descripcion: 'ÃƒÅ¡ltima lectura',
        timezone: timeConfig.timezoneLabel
      },
      data: rows
    });
  } catch (error) {
    console.error('Error en /api/total:', error);
    res.status(500).json({ error: 'Error interno al consultar', details: error.message });
  }
});


// Ã¢Å“â€¦ Endpoint optimizado para Grafana Infinity - Fase Gaseosa (Sin lÃƒÂ­mite)
app.get(API_PREFIX + '/api/vp', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const from = req.query.from;
    const to = req.query.to;

    const fromTime = from ? new Date(from) : new Date(Date.now() - 3600000);
    const toTime = to ? new Date(to) : new Date();

    const diffHours = Math.abs(toTime - fromTime) / 36e5;

    const columns = `
      UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
      DATE_FORMAT(${timeConfig.localExpr}, '%Y-%m-%dT%H:%i:%sZ') AS fecha_creacion_iso,
      temp_liq AS temp_liq,
      ${buildOptionalColumnExpr(hasSecondaryLiquid, 'temp_liq_2', 'temp_liq_2')},
      temp_gas AS temp_gas,
      pres_f_gas AS psi_gas,
      pres_f_liq AS psi_liq
    `;

    // Se elimina la clÃƒÂ¡usula LIMIT de la consulta SQL
    const query = `
      SELECT ${columns}
      FROM mediciones
      WHERE ${timeConfig.sourceColumn} BETWEEN ? AND ?
        AND equipo_id = ?
        AND pres_f_gas IS NOT NULL
      ORDER BY ${timeConfig.sourceColumn} ASC
    `;

    // Se ejecuta la consulta pasando solo los parÃƒÂ¡metros de tiempo
    const [rows] = await pool.execute(query, [fromTime, toTime, equipoId]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        rango_horas: diffHours.toFixed(2),
        total: rows.length,
        desde: fromTime.toISOString(),
        hasta: toTime.toISOString(),
        timezone: timeConfig.timezoneLabel
      },
      series: rows
    });

  } catch (error) {
    console.error('Error en /api/vp:', error);
    res.status(500).json({
      error: 'Error interno al consultar vp',
      details: error.message
    });
  }
});

// Ã¢Å“â€¦ Endpoint optimizado para Grafana Infinity - Sin lÃƒÂ­mite de filas
app.get(API_PREFIX + '/api/qmr', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const from = req.query.from;
    const to = req.query.to;

    // Se definen los rangos de tiempo
    const fromTime = from ? new Date(from) : new Date(Date.now() - 3600000);
    const toTime = to ? new Date(to) : new Date();

    const diffHours = Math.abs(toTime - fromTime) / 36e5;

    // Columnas a consultar
    const columns = `
      UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
      DATE_FORMAT(${timeConfig.localExpr}, '%Y-%m-%dT%H:%i:%sZ') AS fecha_creacion_iso,
      qm_liq,
      ${buildOptionalColumnExpr(hasSecondaryLiquid, 'qm_liq_2', 'qm_liq_2')},
      ${hasSecondaryLiquid
        ? buildCombinedValueExpr('qm_liq', 'qm_liq_2') + ' AS qm_liq_total,'
        : 'qm_liq AS qm_liq_total,'}
      qm_gas
    `;

    // Query modificada: Se eliminÃƒÂ³ la clÃƒÂ¡usula LIMIT
    const query = `
      SELECT ${columns}
      FROM mediciones
      WHERE ${timeConfig.sourceColumn} BETWEEN ? AND ?
        AND equipo_id = ?
        AND qm_liq IS NOT NULL
      ORDER BY ${timeConfig.sourceColumn} ASC
    `;

    // EjecuciÃƒÂ³n de la consulta sin el parÃƒÂ¡metro maxRows
    const [rows] = await pool.execute(query, [fromTime, toTime, equipoId]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        rango_horas: diffHours.toFixed(2),
        total: rows.length,
        desde: fromTime.toISOString(),
        hasta: toTime.toISOString(),
        timezone: timeConfig.timezoneLabel
      },
      series: rows
    });

  } catch (error) {
    console.error('Error en /api/qmr:', error);
    res.status(500).json({
      error: 'Error interno al consultar qmr',
      details: error.message
    });
  }
});


app.get(API_PREFIX + '/api/pressures', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        presion_cabezal,
        presion_casing,
        presion_linea,
        presion_macolla
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `;

    const [rows] = await pool.execute(query, [equipoId]);

    res.json({
      meta: {
        tipo: 'pressures',
        descripcion: 'Presiones actuales del pozo',
        total: rows.length,
        timezone: timeConfig.timezoneLabel
      },
      data: rows
    });

  } catch (error) {
    console.error('Error en /api/pressures:', error);
    res.status(500).json({
      error: 'Error en pressures',
      details: error.message
    });
  }
});


// Endpoint optimizado para Grafana Infinity - clockmeter
app.get(API_PREFIX + '/api/rholiq', async (req, res) => {
  try {
        const equipoId = readRequiredEquipoId(req, res);
        if (equipoId === null) return;
        const timeConfig = getEquipoTimeConfig(equipoId);
        const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

        const query = `
            SELECT 
            UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
            densidad_liq AS densidad,
            ${buildOptionalColumnExpr(hasSecondaryLiquid, 'densidad_liq_2', 'densidad_2')},
            pres_f_gas AS psi_gas,
            pres_f_liq AS psi_liq,
            (pres_f_liq - pres_f_gas) AS delta_p
        FROM mediciones
        WHERE equipo_id = ?
        ORDER BY ${timeConfig.sourceColumn} DESC
        LIMIT 1
        `;


    const [rows] = await pool.execute(query, [equipoId]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        tipo: 'clockmeter',
        total: rows.length,
        descripcion: 'ÃƒÅ¡ltima lectura para relojes de presiÃƒÂ³n y corriente',
        timezone: timeConfig.timezoneLabel
      },
      data: rows
    });
  } catch (error) {
    console.error('Error en /api/rholiq:', error);
    res.status(500).json({ error: 'Error interno al consultar rholiq', details: error.message });
  }
});

app.get(API_PREFIX + '/api/densidadapi', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        densidad_liq AS densidad,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'densidad_liq_2', 'densidad_2')}
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `;

    const [rows] = await pool.execute(query, [equipoId]);

    const RHO_W = 0.999016; // g/cmÃ‚Â³ @60Ã‚Â°F (ASTM/API)
    const data = rows.map(({ time, densidad, densidad_2 }) => {
      const rho = Number(densidad);
      const rho2 = toFiniteNumberOrNull(densidad_2);
      if (!Number.isFinite(rho) || rho <= 0) {
        return {
          time,
          densidad: densidad ?? null,
          densidad_2: rho2,
          api: null,
          api_2: rho2 !== null && rho2 > 0 ? Number((141.5 * (RHO_W / rho2) - 131.5).toFixed(3)) : null,
          error: 'Densidad invÃƒÂ¡lida'
        };
      }
      const api = 141.5 * (RHO_W / rho) - 131.5;
      return {
        time,
        densidad: Number(rho.toFixed(6)),            // g/cmÃ‚Â³
        densidad_2: rho2 === null ? null : Number(rho2.toFixed(6)),
        api: Number(api.toFixed(3)),                 // Ã‚Â°API
        api_2: rho2 !== null && rho2 > 0 ? Number((141.5 * (RHO_W / rho2) - 131.5).toFixed(3)) : null
      };
    });

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        tipo: 'densidadapi',
        total: data.length,
        descripcion: 'ÃƒÅ¡ltima lectura convertida de densidad (g/cmÃ‚Â³) a grados API @60Ã‚Â°F',
        timezone: timeConfig.timezoneLabel
      },
      data
    });
  } catch (error) {
    console.error('Error en /api/densidad-a-api:', error);
    res.status(500).json({ error: 'Error interno al convertir densidad a API', details: error.message });
  }
});

app.get(API_PREFIX + '/api/clockmeter_qm', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    // Tomamos los ÃƒÂºltimos 20 registros para calcular un EMA estable
    // y que la aguja del reloj muestre un valor suavizado en tiempo real
    const alpha = parseFloat(req.query.alpha || '0.05');
    const limit = 20; 

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        qm_liq,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'qm_liq_2', 'qm_liq_2')},
        ${hasSecondaryLiquid
          ? buildCombinedValueExpr('qm_liq', 'qm_liq_2') + ' AS qm_liq_total,'
          : 'qm_liq AS qm_liq_total,'}
        qm_gas
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT ?
    `;

    const [rows] = await pool.execute(query, [equipoId, limit]);

    if (rows.length === 0) {
      return res.json({ meta: { total: 0 }, data: [] });
    }

    // Invertimos el array para procesar del mÃƒÂ¡s antiguo al mÃƒÂ¡s reciente (necesario para EMA)
    let series = rows.reverse();
    const keys = ['qm_liq', 'qm_liq_2', 'qm_liq_total', 'qm_gas'];
    
    // LÃƒÂ³gica de Suavizado EMA
    let lastValidValues = {};
    keys.forEach(key => {
      const initialValue = toFiniteNumberOrNull(series[0][key]);
      lastValidValues[key] = initialValue === null ? null : Math.max(0, initialValue);
    });

    let smoothedResult = {};

    series.forEach((row) => {
      keys.forEach(key => {
        let currentValue = toFiniteNumberOrNull(row[key]);

        // Filtro de Outliers (Negativos o Nulos)
        if (currentValue !== null && currentValue < 0) {
          currentValue = null;
        }

        if (currentValue === null) {
          if (lastValidValues[key] === null) {
            smoothedResult[key] = null;
            return;
          }
          currentValue = lastValidValues[key];
        }

        // CÃƒÂ¡lculo EMA
        const previousValue = lastValidValues[key] === null ? currentValue : lastValidValues[key];
        const smoothedValue = (currentValue * alpha) + (previousValue * (1 - alpha));
        lastValidValues[key] = smoothedValue;
        
        // Guardamos el ÃƒÂºltimo valor procesado para enviarlo al reloj
        smoothedResult[key] = Math.round(smoothedValue * 100) / 100;
        smoothedResult.time = row.time;
      });
    });

    // Formateamos la respuesta igual que el endpoint clockmeter original
    res.json({
      meta: {
        tipo: 'clockmeter_qm',
        descripcion: 'Caudales suavizados para relojes (Gauge)',
        alpha: alpha,
        total: 1,
        timezone: timeConfig.timezoneLabel
      },
      data: [{
        time: smoothedResult.time,
        qm_liq: smoothedResult.qm_liq,
        qm_liq_2: smoothedResult.qm_liq_2,
        qm_liq_total: smoothedResult.qm_liq_total,
        qm_gas: smoothedResult.qm_gas
      }]
    });

  } catch (error) {
    console.error('Ã¢ÂÅ’ Error en /api/clockmeter_qm:', error);
    res.status(500).json({ 
      error: 'Error interno al consultar clockmeter de caudales', 
      details: error.message 
    });
  }
});

// Endpoint optimizado para Grafana Infinity - gasclockmeter
app.get(API_PREFIX + '/api/clockmeter', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        pres_f_liq AS psi_liq,
        temp_liq AS temp,
        ${buildOptionalColumnExpr(hasSecondaryLiquid, 'temp_liq_2', 'temp_2')},
        pres_f_gas AS psi_gas
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `;

    const [rows] = await pool.execute(query, [equipoId]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        tipo: 'clockmeter',
        descripcion: 'ÃƒÅ¡ltima lectura para relojes de gas (presiÃƒÂ³n)',
        total: rows.length,
        timezone: timeConfig.timezoneLabel
      },
      data: rows
    });
  } catch (error) {
    console.error('Error en /api/clockmeter:', error);
    res.status(500).json({ error: 'Error interno al consultar clockmeter', details: error.message });
  }
});

app.get(API_PREFIX + '/api/setpvalve', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        sept_valv AS setpoint_valvula
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `;
    const [rows] = await pool.execute(query, [equipoId]);

    res.json({
      meta: { tipo: 'setpvalve', descripcion: 'Setpoint de la vÃƒÂ¡lvula', total: rows.length, timezone: timeConfig.timezoneLabel },
      data: rows
    });
  } catch (error) {
    console.error('Error en /api/setpvalve:', error);
    res.status(500).json({ error: 'Error en setpvalve', details: error.message });
  }
});

app.get(API_PREFIX + '/api/possvalve', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
        apr_valv AS posicion_valvula
      FROM mediciones
      WHERE equipo_id = ?
      ORDER BY ${timeConfig.sourceColumn} DESC
      LIMIT 1
    `;
    const [rows] = await pool.execute(query, [equipoId]);

    res.json({
      meta: { tipo: 'possvalve', descripcion: 'PosiciÃƒÂ³n actual de la vÃƒÂ¡lvula', total: rows.length, timezone: timeConfig.timezoneLabel },
      data: rows
    });
  } catch (error) {
    console.error('Error en /api/possvalve:', error);
    res.status(500).json({ error: 'Error en possvalve', details: error.message });
  }
});

// Ã‚Â°C Ã¢â€ â€™ Ã‚Â°F
const cToF = c => (c * 9) / 5 + 32;

app.get(API_PREFIX + '/api/temp', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = await getSafeEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const selectColumns = `
      UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
      temp_liq AS temp_liquido,
      ${buildOptionalColumnExpr(hasSecondaryLiquid, 'temp_liq_2', 'temp_liquido_2')},
      temp_gas AS temp_gas
    `;

    const result = await fetchRangeAwareSeriesRows({
      req,
      equipoId,
      timeConfig,
      selectColumns,
      fallbackWindowMs: 3600000
    });

    if (result.range.mode === 'error') {
      return res.status(result.range.status).json({ error: result.range.message });
    }

    const data = result.rows.map(mapTempPayloadRow);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: buildRangeAwareSeriesMeta({
        tipo: 'temp',
        descripcion: 'Temperatura del lÃƒÂ­quido y gas (Ã‚Â°F)',
        total: data.length,
        range: result.range,
        timezoneLabel: timeConfig.timezoneLabel
      }),
      data
    });
  } catch (error) {
    console.error('Error en /api/temp:', error);
    res.status(500).json({ error: 'Error en temp', details: error.message });
  }
});

/*
app.get(API_PREFIX + '/api/drivgain', async (req, res) => {
  try {
    const query = `
      SELECT 
        UNIX_TIMESTAMP(timestamp_hmi) * 1000 AS time
      FROM mediciones
      ORDER BY timestamp_hmi DESC
      LIMIT 1
    `;
    const [rows] = await pool.execute(query);

    // Si hay resultados, genera valores aleatorios entre 0 y 15%
    const data = rows.map(row => ({
      time: row.time,
      drive_gain_liquido: parseFloat((Math.random() * 15).toFixed(2)),
      drive_gain_gas: parseFloat((Math.random() * 15).toFixed(2))
    }));

    res.json({
      meta: {
        tipo: 'drivgain',
        descripcion: 'Drive Gain lÃƒÂ­quido y gas (simulado entre 0Ã¢â‚¬â€œ15%)',
        total: data.length
      },
      data
    });
  } catch (error) {
    console.error('Error en /api/drivgain:', error);
    res.status(500).json({ error: 'Error en drivgain', details: error.message });
  }
});
*/

// Endpoint para obtener el ÃƒÂºltimo valor de drive gain lÃƒÂ­quido y gas
app.get(API_PREFIX + '/api/drivgain', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = await getSafeEquipoTimeConfig(equipoId);
    const hasSecondaryLiquid = await hasSecondaryLiquidColumns();

    const selectColumns = `
      UNIX_TIMESTAMP(${timeConfig.localExpr}) * 1000 AS time,
      driv_gain_liq AS drive_gain_liquido,
      ${buildOptionalColumnExpr(hasSecondaryLiquid, 'driv_gain_liq_2', 'drive_gain_liquido_2')},
      driv_gain_gas AS drive_gain_gas
    `;

    const result = await fetchRangeAwareSeriesRows({
      req,
      equipoId,
      timeConfig,
      selectColumns,
      fallbackWindowMs: 3600000
    });

    if (result.range.mode === 'error') {
      return res.status(result.range.status).json({ error: result.range.message });
    }

    res.json({
      meta: buildRangeAwareSeriesMeta({
        tipo: 'drivgain',
        descripcion: 'Drive Gain lÃƒÂ­quido y gas',
        total: result.rows.length,
        range: result.range,
        timezoneLabel: timeConfig.timezoneLabel
      }),
      data: result.rows.map(mapDriveGainPayloadRow)
    });
  } catch (error) {
    console.error('Error en /api/drivgain:', error);
    res.status(500).json({ error: 'Error en drivgain', details: error.message });
  }
});



app.get(API_PREFIX + '/api/bsw_lab_changes', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const localExprMain = buildLocalTimeExpr(timeConfig.sourceColumn, timeConfig.targetTimezone, 'm');

    const maxRows = parseInt(req.query.maxRows || '5000', 10);

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${localExprMain}) * 1000 AS time,
        DATE_FORMAT(${localExprMain}, '%Y-%m-%d %H:%i:%s') AS fecha_local,
        m.bsw_lab
      FROM mediciones m
      JOIN (
        SELECT MIN(id) AS id
        FROM (
          SELECT 
            id,
            bsw_lab,
            ${timeConfig.sourceColumn} AS source_time,
            LAG(bsw_lab) OVER (ORDER BY ${timeConfig.sourceColumn}) AS prev_bsw,
            LAG(${timeConfig.sourceColumn}) OVER (ORDER BY ${timeConfig.sourceColumn}) AS prev_time
          FROM mediciones
          WHERE bsw_lab IS NOT NULL
            AND equipo_id = ?
        ) AS sub
        WHERE 
          bsw_lab <> prev_bsw
          OR TIMESTAMPDIFF(HOUR, prev_time, source_time) >= 1
        GROUP BY source_time
        ORDER BY source_time DESC
        LIMIT ?
      ) AS filtrado
      ON m.id = filtrado.id
      ORDER BY m.${timeConfig.sourceColumn} DESC;
    `;

    const [rows] = await pool.execute(query, [equipoId, maxRows]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        descripcion: 'HistÃƒÂ³rico de BSW Lab (cambios o lecturas con diferencia >= 1h)',
        total: rows.length,
        timezone: timeConfig.timezoneLabel,
        orden: 'ASC'
      },
      data: rows,
    });
  } catch (error) {
    console.error('Ã¢ÂÅ’ Error en /api/bsw_lab_changes:', error);
    res.status(500).json({
      error: 'Error interno al consultar bsw_lab_changes',
      details: error.message,
    });
  }
});

app.get(API_PREFIX + '/api/densidad_lab_changes', async (req, res) => {
  try {
    const equipoId = readRequiredEquipoId(req, res);
    if (equipoId === null) return;
    const timeConfig = getEquipoTimeConfig(equipoId);
    const localExprMain = buildLocalTimeExpr(timeConfig.sourceColumn, timeConfig.targetTimezone, 'm');

    const maxRows = parseInt(req.query.maxRows || '5000', 10);

    const query = `
      SELECT 
        UNIX_TIMESTAMP(${localExprMain}) * 1000 AS time,
        DATE_FORMAT(${localExprMain}, '%Y-%m-%d %H:%i:%s') AS fecha_local,
        m.densidad_lab
      FROM mediciones m
      JOIN (
        SELECT MIN(id) AS id
        FROM (
          SELECT 
            id,
            densidad_lab,
            ${timeConfig.sourceColumn} AS source_time,
            LAG(densidad_lab) OVER (ORDER BY ${timeConfig.sourceColumn}) AS prev_densidad,
            LAG(${timeConfig.sourceColumn}) OVER (ORDER BY ${timeConfig.sourceColumn}) AS prev_time
          FROM mediciones
          WHERE densidad_lab IS NOT NULL
            AND equipo_id = ?
        ) AS sub
        WHERE 
          densidad_lab <> prev_densidad
          OR TIMESTAMPDIFF(HOUR, prev_time, source_time) >= 1
        GROUP BY source_time
        ORDER BY source_time DESC
        LIMIT ?
      ) AS filtrado
      ON m.id = filtrado.id
      ORDER BY m.${timeConfig.sourceColumn} DESC;
    `;

    const [rows] = await pool.execute(query, [equipoId, maxRows]);

    res.setHeader('Content-Type', 'application/json');
    res.json({
      meta: {
        descripcion: 'HistÃƒÂ³rico de DENSIDAD Lab (cambios o lecturas con diferencia >= 1h)',
        total: rows.length,
        timezone: timeConfig.timezoneLabel,
        orden: 'ASC'
      },
      data: rows,
    });
  } catch (error) {
    console.error('Ã¢ÂÅ’ Error en /api/bsw_lab_changes:', error);
    res.status(500).json({
      error: 'Error interno al consultar bsw_lab_changes',
      details: error.message,
    });
  }
});

// Servir archivos estÃƒÂ¡ticos
app.use(express.static(path.join(__dirname, 'public')));

// Servir interfaz web simple
app.get(API_PREFIX, function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Iniciar servidor
server.listen(port, function () {
  console.log('Listening');
  console.log('Servidor API ejecutandose en http://localhost:' + port);
  console.log('Configurado para servidor privado de Namecheap');
  console.log('Socket.IO activo en ' + SOCKET_PATH + ' con transportes: ' + socketTransports.join(', '));
});

module.exports = app;
module.exports.server = server;
module.exports.io = io;
