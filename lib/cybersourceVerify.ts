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

const isEmptySearchResponse = (error: unknown): boolean => {
  if (!isRecord(error) || !isRecord(error.response)) return false;
  const text = error.response.text;
  if (typeof text !== 'string') return false;
  try {
    const body: unknown = JSON.parse(text);
    if (!isRecord(body)) return false;
    return body.count === 0 || body.totalCount === 0;
  } catch {
    return false;
  }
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
    const searchTransactionIds = async (): Promise<string[]> => {
      const searchApi = new cybersourceRestApi.SearchTransactionsApi(config, apiClient);
      const searchRequest = (query: string) => ({
        save: false,
        offset: 0,
        limit: 50,
        query,
      });

      const createSearch = async (query: string) => new Promise<TransactionSearchResponse>((resolve, reject) => {
        searchApi.createSearch(searchRequest(query), (error, data) => {
          if (error) reject(error);
          else resolve(data);
        });
      });

      let searchResult: TransactionSearchResponse;
      try {
        searchResult = await createSearch(`clientReferenceInformation.code:"${orderId.replace(/"/g, '\\"')}"`);
      } catch {
        searchResult = await createSearch(`clientReferenceInformation.code:${orderId}`);
      }

      const searchId = searchResult.id || searchResult.searchId;
      if (!searchId) {
        return (searchResult._embedded?.transactionSummaries || [])
          .map((item) => item.id || item.requestId || item.transactionId)
          .filter((id): id is string => Boolean(id));
      }

      let results: TransactionSearchResponse;
      try {
        results = await new Promise<TransactionSearchResponse>((resolve, reject) => {
          searchApi.getSearch(searchId, (error, data) => {
            if (error) reject(error);
            else resolve(data);
          });
        });
      } catch (error) {
        if (getHttpStatus(error) === 404 && isEmptySearchResponse(error)) return [];
        throw error;
      }

      return (results._embedded?.transactionSummaries || [])
        .map((item) => item.id || item.requestId || item.transactionId)
        .filter((id): id is string => Boolean(id));
    };

    const transactionApi = new cybersourceRestApi.TransactionDetailsApi(config, apiClient);
    const getTransaction = (id: string) =>
      new Promise<TransactionDetails>((resolve, reject) => {
        transactionApi.getTransaction(id, (error, data) => {
          if (error) reject(error);
          else resolve(data);
        });
      });

    const candidateIds = transactionId ? [transactionId] : [];
    let searchFailed = false;
    let searchReturnedNoMatches = false;
    try {
      const searchedIds = await searchTransactionIds();
      searchReturnedNoMatches = searchedIds.length === 0;
      for (const searchedId of searchedIds) {
        if (!candidateIds.includes(searchedId)) candidateIds.push(searchedId);
      }
    } catch (error) {
      // A known Request ID can still be verified directly if reference search
      // is temporarily unavailable.
      if (!transactionId) throw error;
      searchFailed = true;
    }

    if (candidateIds.length === 0) {
      return {
        ok: false,
        reason: searchReturnedNoMatches
          ? 'CyberSource found no transactions for this booking reference'
          : 'Transaction is not available in CyberSource reporting yet',
        retryable: true,
      };
    }

    let foundDetails = false;
    let foundReferenceMatch = false;
    let notFoundCount = 0;
    let foundAmountBearingTransaction = false;
    let failureReason = 'Transaction authorization/capture was not successful';

    for (const candidateId of candidateIds) {
      let result: TransactionDetails;
      try {
        result = await getTransaction(candidateId);
      } catch (error) {
        if (getHttpStatus(error) === 404) {
          notFoundCount += 1;
          continue;
        }
        throw error;
      }

      foundDetails = true;
      if (result.clientReferenceInformation?.code !== orderId) continue;
      foundReferenceMatch = true;

      const amountValue = result.orderInformation?.amountDetails?.totalAmount;
      if (amountValue === undefined || amountValue === null || amountValue === '') {
        continue;
      }
      foundAmountBearingTransaction = true;
      const paidAmount = Number(amountValue);
      if (!isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.01) {
        failureReason = `Amount mismatch: paid ${amountValue}, expected ${expectedAmount.toFixed(2)}`;
        continue;
      }
      const currency = result.orderInformation?.amountDetails?.currency;
      if (currency !== 'BWP') {
        failureReason = `Currency mismatch: expected BWP, received ${currency || 'unknown'}`;
        continue;
      }

      const applications = result.applicationInformation?.applications || [];
      const authApplication = applications.find((application) => application.name === 'ics_auth');
      const captureApplication = applications.find((application) => application.name === 'ics_bill');
      const authSucceeded = authApplication?.rFlag === 'SOK';
      const captureSucceeded = captureApplication?.rFlag === 'SOK';

      if (expectedOutcome === 'success') {
        if (authSucceeded && (captureSucceeded || !captureApplication)) {
          const status = captureSucceeded ? 'CAPTURED' : 'AUTHORIZED';
          return {
            ok: true,
            reason: status,
            transactionId: candidateId,
            status,
          };
        }
        failureReason = authSucceeded
          ? 'Transaction was authorized but capture is not successful'
          : 'Transaction authorization/capture was not successful';
        continue;
      }

      if (!authSucceeded && authApplication) {
        return {
          ok: true,
          reason: 'DECLINED',
          transactionId: candidateId,
          status: 'DECLINED',
        };
      }
    }

    if (!foundDetails || notFoundCount === candidateIds.length) {
      return {
        ok: false,
        reason: 'Transaction is not available in CyberSource reporting yet',
        retryable: true,
      };
    }
    if (searchFailed && !foundDetails) {
      return {
        ok: false,
        reason: 'Transaction reference search and direct lookup are not currently available',
        retryable: true,
      };
    }
    if (!foundReferenceMatch) {
      return { ok: false, reason: 'Transaction reference does not match this booking' };
    }
    if (!foundAmountBearingTransaction) {
      return {
        ok: false,
        reason: 'CyberSource found only authentication/setup records; no payment transaction is available yet',
        retryable: true,
      };
    }
    return { ok: false, reason: failureReason };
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
