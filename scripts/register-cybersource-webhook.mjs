#!/usr/bin/env node
/**
 * One-time setup: register the payment notification webhook with Cybersource
 * (Notification Subscriptions v2 / KMS egress keys).
 *
 * Flow:
 *   1. Create a digital signature key (Cybersource generates + stores it)
 *   2. Discover the product that carries the payment result events
 *   3. Create the webhook subscription pointing at our endpoint
 *
 * Usage (loads .env / .env.local automatically):
 *   node scripts/register-cybersource-webhook.mjs https://reecabus.co.bw/api/cybersource-webhook
 *
 * Afterwards save the printed CYBERSOURCE_WEBHOOK_SECRET in the app
 * environment (Vercel + .env) so notifications can be signature-verified.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

// Load .env / .env.local (same precedence as Next.js: .env.local wins)
for (const file of ['.env', '.env.local']) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = rawValue.replace(/^["']|["']$/g, '');
    if (file === '.env.local' || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

const notificationUrl = process.argv[2];
if (!notificationUrl || !/^https:\/\//.test(notificationUrl)) {
  console.error('Usage: node scripts/register-cybersource-webhook.mjs https://<your-domain>/api/cybersource-webhook');
  process.exit(1);
}

const { CYBERSOURCE_MERCHANT_ID, CYBERSOURCE_KEY_ID, CYBERSOURCE_SECRET_KEY } = process.env;
if (!CYBERSOURCE_MERCHANT_ID || !CYBERSOURCE_KEY_ID || !CYBERSOURCE_SECRET_KEY) {
  console.error('Missing CYBERSOURCE_MERCHANT_ID / CYBERSOURCE_KEY_ID / CYBERSOURCE_SECRET_KEY env vars');
  process.exit(1);
}
const organizationId = process.env.CYBERSOURCE_ORGANIZATION_ID || CYBERSOURCE_MERCHANT_ID;
const runEnvironment = process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com';
const host = runEnvironment;

// Minimal HTTP-signature client per Cybersource's REST auth spec.
async function cybsRequest(method, path, body) {
  const bodyText = body === undefined ? '' : JSON.stringify(body);
  const date = new Date().toUTCString();
  const digest = 'SHA-256=' + crypto.createHash('sha256').update(bodyText).digest('base64');

  const isGet = method === 'GET';
  const signedHeaderNames = isGet
    ? 'host date request-target v-c-merchant-id'
    : 'host date request-target digest v-c-merchant-id';
  const signingString = isGet
    ? `host: ${host}\ndate: ${date}\nrequest-target: ${method.toLowerCase()} ${path}\nv-c-merchant-id: ${CYBERSOURCE_MERCHANT_ID}`
    : `host: ${host}\ndate: ${date}\nrequest-target: ${method.toLowerCase()} ${path}\ndigest: ${digest}\nv-c-merchant-id: ${CYBERSOURCE_MERCHANT_ID}`;

  const signature = crypto
    .createHmac('sha256', Buffer.from(CYBERSOURCE_SECRET_KEY, 'base64'))
    .update(signingString)
    .digest('base64');

  const headers = {
    'Content-Type': 'application/json;charset=utf-8',
    Accept: 'application/json',
    Host: host,
    Date: date,
    'v-c-merchant-id': CYBERSOURCE_MERCHANT_ID,
    Signature: `keyid="${CYBERSOURCE_KEY_ID}", algorithm="HmacSHA256", headers="${signedHeaderNames}", signature="${signature}"`,
  };
  if (!isGet) headers.Digest = digest;

  const response = await fetch(`https://${host}${path}`, {
    method,
    headers,
    body: isGet ? undefined : bodyText,
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!response.ok) {
    throw new Error(`${method} ${path} → ${response.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  }
  return data;
}

const WANTED_EVENTS = [
  'uc.orders.transactionresults',
  'pts.v2.payments.result',
  'pts.v2.payments.authorizations.result',
  'pts.v2.payments.captures.result',
];

try {
  console.log(`Registering against ${host} for organization ${organizationId}\n`);

  // 1. Digital signature key — Cybersource generates and stores it (CREATE)
  console.log('1/3 Creating digital signature key...');
  const keyResponse = await cybsRequest('POST', '/kms/egress/v2/keys-sym', {
    clientRequestAction: 'CREATE',
    keyInformation: {
      keyType: 'sharedSecret',
      provider: 'nrtd',
      tenant: organizationId,
      organizationId,
    },
  });
  const keyId = keyResponse?.keyInformation?.keyId;
  const sharedSecret = keyResponse?.keyInformation?.key;
  if (!keyId) {
    console.error('Key creation returned no keyId:', JSON.stringify(keyResponse, null, 2));
    process.exit(1);
  }
  console.log(`    keyId: ${keyId}`);

  // 2. Discover which product carries the payment result events
  console.log('2/3 Discovering subscribable products...');
  const products = await cybsRequest('GET', `/notification-subscriptions/v2/products/${organizationId}`);
  const productList = Array.isArray(products) ? products : (products?.products || products?._embedded?.products || []);
  let chosen = null;
  for (const product of productList) {
    const events = product?.events || product?.eventTypes || [];
    const eventNames = events.map(e => (typeof e === 'string' ? e : (e?.eventType || e?.eventName))).filter(Boolean);
    const matched = WANTED_EVENTS.filter(w => eventNames.includes(w));
    if (matched.length > 0) {
      chosen = { productId: product.productId, eventTypes: matched };
      break;
    }
  }
  if (!chosen) {
    console.error('Could not find a product carrying payment result events. Available products:');
    console.error(JSON.stringify(productList, null, 2));
    process.exit(1);
  }
  console.log(`    product: ${chosen.productId} — events: ${chosen.eventTypes.join(', ')}`);

  // 3. Create the webhook subscription
  console.log('3/3 Creating webhook subscription...');
  const created = await cybsRequest('POST', '/notification-subscriptions/v2/webhooks', {
    name: 'Reeca booking payment notifications',
    description: 'Marks bookings paid when Cybersource reports a final payment state',
    organizationId,
    webhookUrl: notificationUrl,
    products: [chosen],
    securityPolicy: {
      securityType: 'key',
      config: { keyId },
    },
    retryPolicy: { strategy: 'STANDARD' },
  });
  console.log('    created:', JSON.stringify(created, null, 2));

  console.log('\nDone. Add this to the app environment (Vercel + .env):');
  console.log(`CYBERSOURCE_WEBHOOK_SECRET=${sharedSecret || '(not returned — check keyInformation in the key response)'}`);
} catch (error) {
  console.error('Webhook registration failed:');
  console.error(error?.message || error);
  process.exit(1);
}
