#!/usr/bin/env node
/**
 * Diagnostic probe: which Unified Checkout clientVersion values does this
 * merchant account accept? Creates (free, unused, self-expiring) capture
 * contexts with a range of versions and reports accepted/rejected.
 *
 * Run: node scripts/probe-uc-version.mjs
 * Uses live credentials from .env — capture contexts cost nothing and expire.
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
const host = process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com';
if (!CYBERSOURCE_MERCHANT_ID || !CYBERSOURCE_KEY_ID || !CYBERSOURCE_SECRET_KEY) {
  console.error('Missing Cybersource env vars');
  process.exit(1);
}
console.log(`Probing client versions against ${host} (merchant ${CYBERSOURCE_MERCHANT_ID})\n`);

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
      Accept: 'application/json',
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

const VERSIONS = ['0.35', '0.36', '0.37', '0.38', '0.39', '0.40', '0.45', '0.50', '0.60', '0.70', '0.80', '0.90', '1.0'];

let best = null;
for (const version of VERSIONS) {
  const body = {
    targetOrigins: ['https://reecabus.co.bw'],
    country: 'BW',
    locale: 'en_US',
    clientVersion: version,
    allowedPaymentTypes: ['PANENTRY'],
    allowedCardNetworks: ['VISA', 'MASTERCARD'],
    completeMandate: { type: 'CAPTURE' },
    data: {
      orderInformation: {
        amountDetails: { totalAmount: '10.00', currency: 'BWP' },
        billTo: {
          firstName: 'Probe', lastName: 'Test', email: 'probe@example.com',
          country: 'BW', address1: 'Gaborone', administrativeArea: 'Gaborone',
          buildingNumber: '1', locality: 'Gaborone', postalCode: '0000', phoneNumber: '70000000',
        },
      },
      clientReferenceInformation: { code: `PROBE-${version}` },
    },
  };
  const res = await cybsRequest('POST', '/up/v1/capture-contexts', body);
  if (res.status === 200 || res.status === 201) {
    console.log(`[OK]   ${version}`);
    best = version;
  } else {
    let msg = res.body;
    try {
      const parsed = JSON.parse(JSON.parse(res.body));
      msg = parsed?.details?.[0]?.message || parsed?.message || res.body;
    } catch {}
    console.log(`[FAIL] ${version} → ${res.status}: ${String(msg).slice(0, 100)}`);
  }
}

console.log(best
  ? `\nNewest accepted version: ${best} — set CYBERSOURCE_UC_CLIENT_VERSION=${best} in Vercel to use it.`
  : '\nNo version accepted — check credentials/environment.');
