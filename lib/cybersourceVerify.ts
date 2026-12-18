import cybersourceRestApi, {
  type CybersourceConfig,
  type TransactionDetails,
  type TransactionSearchResponse,
} from 'cybersource-rest-client';

// Shared Cybersource server-to-server verification. Used by both the browser
// confirmation endpoint and the real Cybersource notification webhook — a
// booking is only ever marked paid after Cybersource itself confirms the
// transaction (status + amount).

export const buildCybersourceConfig = (): CybersourceConfig | null => {
  const merchantId = process.env.CYBERSOURCE_MERCHANT_ID;
  const keyId = process.env.CYBERSOURCE_KEY_ID;
  const secretKey = process.env.CYBERSOURCE_SECRET_KEY;
  if (!merchantId || !keyId || !secretKey) return null;
  return {
    authenticationType: 'http_signature',
    runEnvironment: process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com',
    merchantID: merchantId,
    merchantKeyId: keyId,
    merchantsecretKey: secretKey,
    keyAlias: merchantId,
    keyPass: merchantId,
    keyFileName: merchantId,
    keysDirectory: './',
    logConfiguration: {
      enableLog: false,
      logFileName: 'cybs',
      logDirectory: 'log',
      logFileMaxSize: '5242880',
      loggingLevel: 'debug',
      enableMasking: true,
    },
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

// paymentResult is the decoded complete() JWT payload (or the raw JWT string).
// Pull the Cybersource transaction id out of whichever shape arrives.
export const extractTransactionId = (paymentResult: unknown): string | null => {
  if (!paymentResult) return null;
  let obj: unknown = paymentResult;
  if (typeof paymentResult === 'string') {
    const parts = paymentResult.split('.');
    if (parts.length !== 3) return null;
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      obj = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    } catch {
      return null;
    }
  }
  if (!isRecord(obj)) return null;
  const id = obj.transactionId || obj.id || obj.paymentId;
  return typeof id === 'string' ? id : null;
};

// Ask Cybersource for the authoritative state of the transaction and check it
// actually paid for THIS booking (status + amount).
export const verifyWithCybersource = async (
  transactionId: string | null,
  orderId: string,
  expectedAmount: number,
  expectedOutcome: 'success' | 'failure' = 'success'
): Promise<{ ok: boolean; reason: string; transactionId?: string; status?: string }> => {
  const config = buildCybersourceConfig();
  if (!config) {
    return { ok: false, reason: 'Payment gateway is not configured' };
  }
  try {
    const apiClient = new cybersourceRestApi.ApiClient();

    // Fallback: no transaction id available — find the transaction by the
    // orderId we set as clientReferenceInformation.code.
    if (!transactionId) {
      const searchApi = new cybersourceRestApi.SearchTransactionsApi(config, apiClient);
      const searchRequest = {
        save: false,
        query: `clientReferenceInformation.code:${orderId}`,
      };
      const searchResult = await new Promise<TransactionSearchResponse>((resolve, reject) => {
        searchApi.createSearch(searchRequest, (error, data) => {
          if (error) reject(error);
          else resolve(data);
        });
      });
      const transactions = searchResult?._embedded?.transactionSummaries || [];
      transactionId = transactions[0]?.id || null;
      if (!transactionId) {
        return { ok: false, reason: 'No transaction found for this order' };
      }
    }

    const verifiedTransactionId = transactionId;
    const transactionApi = new cybersourceRestApi.TransactionDetailsApi(config, apiClient);
    const result = await new Promise<TransactionDetails>((resolve, reject) => {
      transactionApi.getTransaction(verifiedTransactionId, (error, data) => {
        if (error) reject(error);
        else resolve(data);
      });
    });

    if (result.clientReferenceInformation?.code !== orderId) {
      return { ok: false, reason: 'Transaction reference does not match this booking' };
    }

    const status = String(result?.status || '').toUpperCase();
    const acceptedStatuses = expectedOutcome === 'success'
      ? ['AUTHORIZED', 'CAPTURED']
      : ['DECLINED', 'CANCELLED', 'FAILED', 'EXPIRED', 'VOIDED', 'REVERSED'];
    if (!acceptedStatuses.includes(status)) {
      return { ok: false, reason: `Transaction status is ${status || 'unknown'}`, status };
    }

    const amountValue = result.orderInformation?.amountDetails?.totalAmount;
    const paidAmount = Number(amountValue);
    if (!isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.01) {
      return { ok: false, reason: `Amount mismatch: paid ${amountValue ?? 'unknown'}, expected ${expectedAmount.toFixed(2)}` };
    }
    const currency = result.orderInformation?.amountDetails?.currency;
    if (currency !== 'BWP') {
      return { ok: false, reason: `Currency mismatch: expected BWP, received ${currency || 'unknown'}` };
    }

    return { ok: true, reason: status, transactionId: verifiedTransactionId, status };
  } catch (err) {
    console.error('[CYBERSOURCE-VERIFY] Verification failed:', err instanceof Error ? err.message : err);
    return { ok: false, reason: 'Could not verify transaction with payment gateway' };
  }
};
