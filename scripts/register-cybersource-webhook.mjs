#!/usr/bin/env node
/**
 * One-time setup: register the payment notification webhook with Cybersource.
 *
 * Usage (with the same env vars as the app):
 *   CYBERSOURCE_MERCHANT_ID=... CYBERSOURCE_KEY_ID=... CYBERSOURCE_SECRET_KEY=... \
 *   CYBERSOURCE_RUN_ENVIRONMENT=api.cybersource.com \
 *   node scripts/register-cybersource-webhook.mjs https://reecabus.co.bw/api/cybersource-webhook
 *
 * Generates a shared secret, registers the webhook subscription, and prints
 * the secret — save it as CYBERSOURCE_WEBHOOK_SECRET in the app environment
 * so incoming notifications can be signature-verified.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cybersourceRestApi = require('cybersource-rest-client');

// Load .env / .env.local (same precedence as Next.js: .env.local wins) so the
// script picks up the app's Cybersource credentials without manual exports.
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

const runEnvironment = process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com';
const sharedSecret = crypto.randomBytes(32).toString('base64');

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

const webhook = {
  name: 'Reeca booking payment notifications',
  notificationUrl,
  enabled: true,
  events: [
    'pts.v2.payments.result',
    'pts.v2.payments.authorizations.result',
    'pts.v2.payments.captures.result',
  ],
  securityPolicy: {
    securityType: 'sharedSecret',
    config: { sharedSecret },
  },
  retryPolicy: { strategy: 'STANDARD' },
};

const apiClient = new cybersourceRestApi.ApiClient();
const api = new cybersourceRestApi.CreateNewWebhooksApi(configObj, apiClient);

api.notificationSubscriptionsV2WebhooksPost({ createWebhook: webhook }, (error, data, response) => {
  if (error) {
    console.error('Webhook registration failed:');
    console.error(typeof error === 'object' ? JSON.stringify(error, null, 2) : error);
    process.exit(1);
  }
  console.log('Webhook registered against', runEnvironment);
  console.log('Response:', JSON.stringify(data, null, 2));
  console.log('\nAdd this to the app environment (Vercel + .env):');
  console.log(`CYBERSOURCE_WEBHOOK_SECRET=${sharedSecret}`);
});
