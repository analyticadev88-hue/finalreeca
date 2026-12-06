import cybersourceRestApi from 'cybersource-rest-client';

// Shared Cybersource server-to-server verification. Used by both the browser
// confirmation endpoint and the real Cybersource notification webhook — a
// booking is only ever marked paid after Cybersource itself confirms the
// transaction (status + amount).

export const buildCybersourceConfig = () => {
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

// paymentResult is the decoded complete() JWT payload (or the raw JWT string).
// Pull the Cybersource transaction id out of whichever shape arrives.
export const extractTransactionId = (paymentResult: any): string | null => {
  if (!paymentResult) return null;
  let obj = paymentResult;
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
  return obj?.transactionId || obj?.id || obj?.paymentId || null;
};

// Ask Cybersource for the authoritative state of the transaction and check it
// actually paid for THIS booking (status + amount).
export const verifyWithCybersource = async (
  transactionId: string | null,
  orderId: string,
  expectedAmount: number
): Promise<{ ok: boolean; reason: string; transactionId?: string }> => {
  const config = buildCybersourceConfig();
  if (!config) {
    return { ok: false, reason: 'Payment gateway is not configured' };
  }
  try {
    const apiClient = new cybersourceRestApi.ApiClient();

    // Fallback: no transaction id available — find the transaction by the
    // orderId we set as clientReferenceInformation.code.
    if (!transactionId) {
      const searchApi = new cybersourceRestApi.TransactionSearchApi(config, apiClient);
      const searchRequest: any = {
        save: false,
        query: `clientReferenceInformation.code:${orderId}`,
      };
      const searchResult: any = await new Promise((resolve, reject) => {
        searchApi.createSearchRequest(searchRequest, (error: any, data: any) => {
          if (error) reject(error);
          else resolve(data);
        });
      });
      const transactions = searchResult?._embedded?.transactions || [];
      transactionId = transactions[0]?.id || null;
      if (!transactionId) {
        return { ok: false, reason: 'No transaction found for this order' };
      }
    }

    const paymentsApi = new cybersourceRestApi.PaymentsApi(config, apiClient);
    const result: any = await new Promise((resolve, reject) => {
      paymentsApi.getPaymentDetails(transactionId as string, (error: any, data: any) => {
        if (error) reject(error);
        else resolve(data);
      });
    });

    const status = String(result?.status || '').toUpperCase();
    const acceptedStatuses = ['AUTHORIZED', 'CAPTURED', 'PENDING_REVIEW', 'AUTHORIZED_PENDING_REVIEW'];
    if (!acceptedStatuses.includes(status)) {
      return { ok: false, reason: `Transaction status is ${status || 'unknown'}` };
    }

    const paidAmount = parseFloat(result?.orderInformation?.amountDetails?.totalAmount ?? 'NaN');
    if (!isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.01) {
      return { ok: false, reason: `Amount mismatch: paid ${result?.orderInformation?.amountDetails?.totalAmount}, expected ${expectedAmount.toFixed(2)}` };
    }

    return { ok: true, reason: status, transactionId };
  } catch (err: any) {
    console.error('[CYBERSOURCE-VERIFY] Verification failed:', err?.message || err);
    return { ok: false, reason: 'Could not verify transaction with payment gateway' };
  }
};
