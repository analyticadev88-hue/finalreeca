#!/usr/bin/env node
/**
 * One-time setup: register the payment notification webhook with Cybersource
 * (Notification Subscriptions v2).
 *
 * Flow:
 *   1. Create an egress symmetric key (Cybersource generates + stores it)
 *   2. Discover the product that carries the payment result events
 *   3. Create the webhook subscription pointing at our endpoint
 *
 * Usage (loads .env / .env.local automatically):
 *   node scripts/register-cybersource-webhook.mjs https://reecabus.co.bw/api/cybersource-webhook
 *
 * Afterwards save the printed CYBERSOURCE_WEBHOOK_SECRET in the app
 * environment (Vercel + .env) so notifications can be signature-verified.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cybersourceRestApi = require('cybersource-rest-client');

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
const configObj = {
  authenticationType: 'http_signature',
  runEnvironment,
  merchantID: CYBERSOURCE_MERCHANT_ID,
  merchantKeyId: CYBERSOURCE_KEY_ID,
  merchantsecretKey: CYBERSOURCE_SECRET_KEY,
  keyAlias: CYBERSOURCE_MERCHANT_ID,
  keyPass: CYBERSOURCE_MERCHANT_ID,
  keyFileName: CYBERSOURCE_MERCHANT_ID,
  keysDirectory: './',
  logConfiguration: { enableLog: false, logFileName: 'cybs', logDirectory: 'log', logFileMaxSize: '5242880', loggingLevel: 'error', enableMasking: true },
};

const apiClient = new cybersourceRestApi.ApiClient();
const api = new cybersourceRestApi.CreateNewWebhooksApi(configObj, apiClient);

const call = (fn, opts) => new Promise((resolve, reject) => {
  fn.call(api, opts, (error, data) => (error ? reject(error) : resolve(data)));
});

const WANTED_EVENTS = [
  'pts.v2.payments.result',
  'pts.v2.payments.authorizations.result',
  'pts.v2.payments.captures.result',
];

try {
  console.log(`Registering against ${runEnvironment} for organization ${organizationId}\n`);

  // 1. Egress symmetric key — Cybersource generates and stores it (CREATE)
  console.log('1/3 Creating egress symmetric key...');
  const keyResponse = await call(api.saveSymEgressKey, {
    saveSymEgressKey: {
      clientRequestAction: 'CREATE',
      keyInformation: {
        keyType: 'sharedSecret',
        provider: 'nrtd',
        tenant: organizationId,
        organizationId,
        expiryDuration: 365,
      },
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
  const products = await call(api.findProductsToSubscribe, organizationId);
  const productList = Array.isArray(products) ? products : (products?.products || products?._embedded?.products || []);
  let chosen = null;
  for (const product of productList) {
    const events = product?.events || product?.eventTypes || [];
    const eventNames = events.map(e => (typeof e === 'string' ? e : e?.eventType)).filter(Boolean);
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
  const webhook = {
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
  };
  const created = await call(api.notificationSubscriptionsV2WebhooksPost, { createWebhook: webhook });
  console.log('    created:', JSON.stringify(created, null, 2));

  console.log('\nDone. Add this to the app environment (Vercel + .env):');
  console.log(`CYBERSOURCE_WEBHOOK_SECRET=${sharedSecret || '(not returned — check keyInformation in the key response)'}`);
} catch (error) {
  console.error('Webhook registration failed:');
  console.error(error?.response?.text || (typeof error === 'object' ? JSON.stringify(error, null, 2) : error));
  process.exit(1);
}
