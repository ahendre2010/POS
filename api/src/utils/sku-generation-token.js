'use strict';

/* Stateless proof that this server generated one exact SKU for one branch. */

const crypto = require('crypto');
const { currentSecret } = require('../db/tenant-context');

const DEV_FALLBACK = crypto.randomBytes(32).toString('hex');
const secret = () =>
  currentSecret('JWT_SECRET', process.env.JWT_SECRET || process.env.ENCRYPTION_KEY || DEV_FALLBACK);
const b64 = (value) => Buffer.from(value).toString('base64url');

function sign(payload) {
  const body = b64(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verify(token) {
  if (!token || typeof token !== 'string' || token.length > 1000) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac('sha256', secret()).update(parts[0]).digest('base64url');
  const actual = Buffer.from(parts[1]);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length || !crypto.timingSafeEqual(actual, wanted)) return null;
  try {
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (error) {
    return null;
  }
}

function signSkuGeneration({ licenseId, branchId, sku, schemeId, sequence }) {
  return sign({
    v: 1,
    license_id: String(licenseId || ''),
    branch_id: String(branchId || ''),
    sku: String(sku || ''),
    scheme_id: String(schemeId || ''),
    sequence: Number(sequence) || 0,
  });
}

function verifySkuGeneration(token, { licenseId, branchId, sku }) {
  const payload = verify(token);
  if (!payload || payload.v !== 1) return false;
  return (
    payload.license_id === String(licenseId || '') &&
    payload.branch_id === String(branchId || '') &&
    payload.sku === String(sku || '')
  );
}

module.exports = { signSkuGeneration, verifySkuGeneration };
