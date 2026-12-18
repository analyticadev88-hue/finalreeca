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

const getHttpStatus = (error: unknown): number | undefined => {
  if (!isRecord(error)) return undefined;
  const response = isRecord(error.response) ? error.response : {};
  const status = error.status ?? response.status;
  return typeof status === 'number' ? status : undefined;
};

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
): Promise<{ ok: boolean; reason: string; transactionId?: string; status?: string; retryable?: boolean }> => {
  const config = buildCybersourceConfig();
  if (!config) {
    return { ok: false, reason: 'Payment gateway is not configured' };
  }
  try {
    const apiClient = new cybersourceRestApi.ApiClient();
    const searchTransactionId = async (): Promise<string | null> => {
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
      return searchResult?._embedded?.transactionSummaries?.[0]?.id || null;
    };

    // The transaction may not be indexed immediately. Search by our booking
    // reference when the browser supplied no usable ID.
    let verifiedTransactionId = transactionId;
    if (!verifiedTransactionId) {
      verifiedTransactionId = await searchTransactionId();
      if (!verifiedTransactionId) {
        return {
          ok: false,
          reason: 'Transaction is not available in CyberSource reporting yet',
          retryable: true,
        };
      }
    }

    const transactionApi = new cybersourceRestApi.TransactionDetailsApi(config, apiClient);
    const getTransaction = (id: string) =>
      new Promise<TransactionDetails>((resolve, reject) => {
        transactionApi.getTransaction(id, (error, data) => {
          if (error) reject(error);
          else resolve(data);
        });
      });
    let result: TransactionDetails;
    try {
      result = await getTransaction(verifiedTransactionId);
    } catch (error) {
      if (getHttpStatus(error) !== 404) throw error;

      // The client result can contain an ID that TSS does not recognize.
      // Resolve it from our booking reference before deciding the transaction
      // is still unavailable.
      const searchedId = await searchTransactionId();
      if (!searchedId || searchedId === verifiedTransactionId) {
        return {
          ok: false,
          reason: 'Transaction is not available in CyberSource reporting yet',
          retryable: true,
        };
      }
      verifiedTransactionId = searchedId;
      try {
        result = await getTransaction(verifiedTransactionId);
      } catch (retryError) {
        if (getHttpStatus(retryError) !== 404) throw retryError;
        return {
          ok: false,
          reason: 'Transaction is not available in CyberSource reporting yet',
          retryable: true,
        };
      }
    }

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
    const status = getHttpStatus(err);
    console.error('[CYBERSOURCE-VERIFY] Verification request failed', { orderId, status });
    if (status === 404) {
      return {
        ok: false,
        reason: 'Transaction is not available in CyberSource reporting yet',
        retryable: true,
      };
    }
    return { ok: false, reason: 'Could not verify transaction with payment gateway' };
  }
};
