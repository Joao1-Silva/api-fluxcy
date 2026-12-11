'use strict';

const { createPublicKey, verify } = require('node:crypto');

const DASHBOARD_KEY_URL = 'https://dashboard.fluxcy.xyz/api/reports/wt04-key';
let cachedKey;
let cacheUntil = 0;

async function loadPublicKey() {
  const response = await fetch(DASHBOARD_KEY_URL, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Dashboard key unavailable');
  const { key } = await response.json();
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(key)) {
    throw new Error('Invalid dashboard verification key');
  }
  const publicKey = createPublicKey({ key: Buffer.from(key, 'base64url'), type: 'spki', format: 'der' });
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Unexpected dashboard key type');
  return publicKey;
}

async function verifyWt04ExportProof(proof, from, to) {
  const parts = typeof proof === 'string' && /^(\d{10})\.([A-Za-z0-9_-]{86})$/.exec(proof);
  if (!parts) return false;
  const [, expiry, signature] = parts;
  const expires = Number(expiry);
  const now = Math.floor(Date.now() / 1000);
  if (expires <= now || expires > now + 35) return false;

  if (Date.now() >= cacheUntil) {
    cacheUntil = Date.now() + 10_000;
    cachedKey = loadPublicKey();
  }
  const publicKey = await cachedKey;
  const payload = Buffer.from(`fluxcy:wt04-raw:v1\n14\n${from.toISOString()}\n${to.toISOString()}\n${expiry}`);
  return expires > Math.floor(Date.now() / 1000) &&
    verify(null, payload, publicKey, Buffer.from(signature, 'base64url'));
}

module.exports = { verifyWt04ExportProof };
