#!/usr/bin/env node
/**
 * Diagnostic probe: tries several documented payload shapes for
 * POST /kms/egress/v2/keys-sym and reports which (if any) the account accepts.
 * Run: node scripts/probe-egress-key.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

for (const file of ['.env', '.env.local']) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, '');
    if (file === '.env.local' || process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const { CYBERSOURCE_MERCHANT_ID, CYBERSOURCE_KEY_ID, CYBERSOURCE_SECRET_KEY } = process.env;
const organizationId = process.env.CYBERSOURCE_ORGANIZATION_ID || CYBERSOURCE_MERCHANT_ID;
const host = process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com';
if (!CYBERSOURCE_MERCHANT_ID || !CYBERSOURCE_KEY_ID || !CYBERSOURCE_SECRET_KEY) {
  console.error('Missing Cybersource env vars');
  process.exit(1);
}

async function cybsRequest(method, path, body) {
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const date = new Date().toUTCString();
  const digest = 'SHA-256=' + crypto.createHash('sha256').update(bodyText).digest('base64');
  const signingString = `host: ${host}\ndate: ${date}\nrequest-target: ${method.toLowerCase()} ${path}\ndigest: ${digest}\nv-c-merchant-id: ${CYBERSOURCE_MERCHANT_ID}`;
  const signature = crypto.createHmac('sha256', Buffer.from(CYBERSOURCE_SECRET_KEY, 'base64')).update(signingString).digest('base64');
  const response = await fetch(`https://${host}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      Accept: 'application/hal+json;charset=utf-8',
      Host: host,
      Date: date,
      Digest: digest,
      'v-c-merchant-id': CYBERSOURCE_MERCHANT_ID,
      Signature: `keyid="${CYBERSOURCE_KEY_ID}", algorithm="HmacSHA256", headers="host date request-target digest v-c-merchant-id", signature="${signature}"`,
    },
    body: bodyText,
  });
  return { status: response.status, body: await response.text() };
}

const variants = [
  ['minimal (docs: BofA)', { clientRequestAction: 'CREATE', keyInformation: { keyType: 'sharedSecret', organizationId, expiryDuration: 365 } }],
  ['nrtd + tenant + expiry', { clientRequestAction: 'CREATE', keyInformation: { keyType: 'sharedSecret', provider: 'nrtd', tenant: organizationId, organizationId, expiryDuration: 365 } }],
  ['CYBS + tenant + expiry', { clientRequestAction: 'CREATE', keyInformation: { keyType: 'sharedSecret', provider: 'CYBS', tenant: organizationId, organizationId, expiryDuration: 365 } }],
  ['nrtd + tenant, no expiry', { clientRequestAction: 'CREATE', keyInformation: { keyType: 'sharedSecret', provider: 'nrtd', tenant: organizationId, organizationId } }],
  ['expiry as string', { clientRequestAction: 'CREATE', keyInformation: { keyType: 'sharedSecret', provider: 'nrtd', tenant: organizationId, organizationId, expiryDuration: '365' } }],
  ['STORE with own key', { clientRequestAction: 'STORE', keyInformation: { keyType: 'sharedSecret', provider: 'nrtd', tenant: organizationId, organizationId, expiryDuration: 365, key: crypto.randomBytes(32).toString('base64') } }],
];

for (const [label, body] of variants) {
  const res = await cybsRequest('POST', '/kms/egress/v2/keys-sym', body);
  const short = res.body.length > 220 ? res.body.slice(0, 220) + '…' : res.body;
  console.log(`\n[${res.status}] ${label}\n  ${short}`);
  if (res.status === 200 || res.status === 201) {
    console.log('\n*** THIS VARIANT WORKS — use it in the registration script ***');
    break;
  }
}
