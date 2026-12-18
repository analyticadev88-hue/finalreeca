declare module 'cybersource-rest-client' {
  export interface CybersourceConfig {
    authenticationType: 'http_signature';
    runEnvironment: string;
    merchantID: string;
    merchantKeyId: string;
    merchantsecretKey: string;
    keyAlias: string;
    keyPass: string;
    keyFileName: string;
    keysDirectory: string;
    logConfiguration: {
      enableLog: boolean;
      logFileName: string;
      logDirectory: string;
      logFileMaxSize: string;
      loggingLevel: string;
      enableMasking: boolean;
    };
  }

  export interface TransactionDetails {
    id?: string;
    status?: string;
    decision?: string;
    applicationInformation?: {
      status?: string;
      reasonCode?: string;
      applications?: Array<{
        name?: string;
        status?: string;
        reasonCode?: string;
        rCode?: string;
        rFlag?: string;
        rMessage?: string;
        returnCode?: number;
      }>;
    };
    clientReferenceInformation?: { code?: string };
    orderInformation?: {
      amountDetails?: {
        totalAmount?: string;
        currency?: string;
      };
    };
  }

  export interface TransactionSearchResponse {
    id?: string;
    searchId?: string;
    _embedded?: {
      transactionSummaries?: Array<{
        id?: string;
        requestId?: string;
        transactionId?: string;
      }>;
    };
  }

  type Callback<T> = (error: unknown, data: T, response?: unknown) => void;

  class ApiClient {}

  class GenerateUnifiedCheckoutCaptureContextRequest {
    targetOrigins: string[];
    country: string;
    locale: string;
    clientVersion: string;
    allowedPaymentTypes: string[];
    allowedCardNetworks: string[];
    completeMandate: { type: 'CAPTURE' };
    data: {
      orderInformation: {
        amountDetails: { totalAmount: string; currency: string };
        billTo: {
          firstName: string;
          lastName: string;
          email: string;
          country: string;
          address1: string;
          administrativeArea: string;
          buildingNumber: string;
          locality: string;
          postalCode: string;
          phoneNumber: string;
        };
      };
      clientReferenceInformation: { code: string };
    };
  }

  class UnifiedCheckoutCaptureContextApi {
    constructor(config: CybersourceConfig, apiClient: ApiClient);
    generateUnifiedCheckoutCaptureContext(
      request: GenerateUnifiedCheckoutCaptureContextRequest,
      callback: Callback<unknown>
    ): void;
  }

  class SearchTransactionsApi {
    constructor(config: CybersourceConfig, apiClient: ApiClient);
    createSearch(
      request: { save: boolean; query: string },
      callback: Callback<TransactionSearchResponse>
    ): void;
    getSearch(
      searchId: string,
      callback: Callback<TransactionSearchResponse>
    ): void;
  }

  class TransactionDetailsApi {
    constructor(config: CybersourceConfig, apiClient: ApiClient);
    getTransaction(id: string, callback: Callback<TransactionDetails>): void;
  }

  const cybersourceRestApi: {
    ApiClient: typeof ApiClient;
    GenerateUnifiedCheckoutCaptureContextRequest: typeof GenerateUnifiedCheckoutCaptureContextRequest;
    UnifiedCheckoutCaptureContextApi: typeof UnifiedCheckoutCaptureContextApi;
    SearchTransactionsApi: typeof SearchTransactionsApi;
    TransactionDetailsApi: typeof TransactionDetailsApi;
  };

  export default cybersourceRestApi;
}
