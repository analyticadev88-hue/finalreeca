import React, { useEffect, useState, useCallback, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import debounce from 'lodash.debounce';

// Payment gateway switch: 'cybersource' (default, primary) or 'dpo' (backup).
// Set NEXT_PUBLIC_PAYMENT_GATEWAY=dpo to route card payments through DPO
// without a code change. When Cybersource fails at runtime, the error screen
// also offers the DPO backup gateway directly.
const PAYMENT_GATEWAY = (process.env.NEXT_PUBLIC_PAYMENT_GATEWAY || 'cybersource').trim().toLowerCase();

// Reject a promise that takes too long, so a silently-hanging gateway call
// becomes a visible error instead of a blank box forever.
const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(label)), ms)),
  ]);

// True once the Cybersource checkout UI exists anywhere on the page. Sidebar
// mode renders into a Cybersource-owned overlay/iframe, not necessarily into
// our paymentSelection container, so check document-wide.
const cybersourceUiRendered = (): boolean => {
  const container = document.querySelector('#unified-checkout-buttons');
  if (container && container.children.length > 0) return true;
  return !!document.querySelector(
    'iframe[src*="cybersource"], iframe[src*="up.cybersource"], iframe[name*="cybersource"], [class*="cybersource"] iframe'
  );
};

export interface BookingData {
  tripId: string;
  totalPrice: number;
  selectedSeats: string[];
  departureSeats: string[];
  returnSeats?: string[];
  passengers: {
    firstName: string;
    lastName: string;
    seatNumber: string;
    title: string;
    isReturn: boolean;
  }[];
  userName: string;
  userEmail: string;
  userPhone: string;
  boardingPoint: string;
  droppingPoint: string;
  orderId: string;
  contactDetails: any;
  emergencyContact: any;
  paymentMode: string;
  returnTripId?: string;
  returnBoardingPoint?: string;
  returnDroppingPoint?: string;
  discountAmount?: number;
  agentId?: string;
  consultantId?: string;
  addons?: any;
}

interface PaymentGatewayProps {
  bookingData: BookingData;
  onPaymentComplete: () => void;
  setShowPayment: (show: boolean) => void;
  onReservationConflict?: (message?: string) => void;
}

export default function PaymentGateway({
  bookingData,
  onPaymentComplete,
  setShowPayment,
  onReservationConflict,
}: PaymentGatewayProps) {
  const [isProcessing, setIsProcessing] = useState(true);
  const [error, setError] = useState('');
  const [showCheckout, setShowCheckout] = useState(false);
  const [paymentProcessing, setPaymentProcessing] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [dpoFallbackAvailable, setDpoFallbackAvailable] = useState(false);
  const [stage, setStage] = useState('Contacting payment provider…');
  const [paymentFormReady, setPaymentFormReady] = useState(false);
  const isProcessingRef = useRef(false);

  // Warm up connections to Cybersource hosts so the checkout library and API
  // calls skip DNS/TLS setup when they fire.
  useEffect(() => {
    ['https://api.cybersource.com', 'https://apitest.cybersource.com', 'https://flex.cybersource.com'].forEach((href) => {
      if (document.querySelector(`link[rel="preconnect"][href="${href}"]`)) return;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = href;
      document.head.appendChild(link);
    });
  }, []);

  // Detect when the Cybersource UI has actually rendered anywhere on the
  // page, so the "loading payment form" placeholder can be swapped out.
  useEffect(() => {
    if (!showCheckout) return;
    const interval = setInterval(() => {
      if (cybersourceUiRendered()) {
        setPaymentFormReady(true);
        clearInterval(interval);
      }
    }, 300);
    return () => clearInterval(interval);
  }, [showCheckout]);

  const sessionCreatedRef = useRef(false);
  const upRef = useRef<any>(null);
  const cancelRejectRef = useRef<((e: Error) => void) | null>(null);
  const orderIdRef = useRef<string>('');

  const createSession = async (paymentData: BookingData) => {
    if (isProcessingRef.current || sessionCreatedRef.current) return;
    isProcessingRef.current = true;
    try {
      // If payment mode is already paid or a consultant/manual collection method, skip the payment gateway and mark as paid.
      // Bank Deposit should NOT be treated as paid — it requires confirmation and possibly manual reconciliation.
      const normalizedPaymentMode = (paymentData.paymentMode || '').trim().toLowerCase();
      const manualPaidModes = new Set([
        'reservation paid',
        'cash',
        'swiped at the office',
        'swiped on board',
        'pay2cell',
        'cashplus',
        'orange money',
      ]);
      if (manualPaidModes.has(normalizedPaymentMode)) {
        const response = await fetch('/api/create-dpo-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...paymentData, skipDPO: true }),
        });
        const data = await response.json();
        if (data.success && data.orderId) {
          // Redirect to the ticket page for download/print
          window.location.href = `/ticket/${data.orderId}`;
          return;
        } else {
          setError(data.error || 'Failed to create booking. Please try again.');
          setIsProcessing(false);
        }
        return;
      }

      // Gateway toggle: route card payments through the DPO backup gateway.
      if (PAYMENT_GATEWAY === 'dpo') {
        await startDpoPayment(paymentData);
        return;
      }

      // 1. Fetch Capture Context from backend
      const response = await fetch('/api/create-capture-context', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(paymentData),
      });

      const data = await response.json();

      if (!response.ok || data.error) {
        setError(data.error || 'Failed to initialize checkout. Please try again.');
        setDpoFallbackAvailable(true);
        setIsProcessing(false);
        isProcessingRef.current = false;
        return;
      }

      sessionCreatedRef.current = true;

      const captureContext = data.captureContext;
      const orderId = data.orderId;
      orderIdRef.current = orderId;
      setStage('Secure session created — loading payment library…');

      // 2. Extract client library URL from capture context JWT
      const payloadBase64 = captureContext.split('.')[1];
      const payload = JSON.parse(atob(payloadBase64));
      const clientLibraryUrl = payload.ctx[0].data.clientLibrary;
      console.log('[UPE] capture context targetOrigins:', payload.targetOrigins, '| clientLibrary:', clientLibraryUrl, '| page origin:', window.location.origin);

      // 3. Dynamically inject the Unified Checkout script (once)
      if (document.getElementById('cybersource-upe')) {
        initializeUnifiedCheckout(captureContext, orderId);
        return;
      }
      const script = document.createElement('script');
      script.id = 'cybersource-upe';
      script.src = clientLibraryUrl;
      script.async = true;
      script.onload = () => {
        setStage('Payment library loaded — preparing checkout…');
        initializeUnifiedCheckout(captureContext, orderId);
      };
      script.onerror = () => {
        setError('Failed to load payment gateway. Please check your connection.');
        setDpoFallbackAvailable(true);
        setIsProcessing(false);
      };
      document.body.appendChild(script);

    } catch (err) {
      setError('An unexpected error occurred during payment processing');
      setDpoFallbackAvailable(true);
      setIsProcessing(false);
      console.error('Payment initiation failed:', err);
    } finally {
      isProcessingRef.current = false;
    }
  };

  // DPO backup flow: reserve the seats optimistically, create a DPO session
  // and redirect to the DPO hosted payment page. Used when
  // NEXT_PUBLIC_PAYMENT_GATEWAY=dpo, or when the user chooses the backup
  // gateway after a Cybersource failure.
  const startDpoPayment = async (paymentData: BookingData) => {
    setIsProcessing(true);
    setError('');
    setDpoFallbackAvailable(false);
    try {
      // Attempt to reserve seats optimistically for this orderId
      try {
        const seatsToReserve = paymentData.selectedSeats || paymentData.departureSeats || [];
        const res = await fetch('/api/reserve-seat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tripId: paymentData.tripId, seats: seatsToReserve, reservedBy: paymentData.orderId }),
        });
        if (res.status === 409) {
          const err = await res.json();
          const msg = err?.error || 'Selected seats are no longer available.';
          setError(msg);
          setIsProcessing(false);
          if (onReservationConflict) onReservationConflict(msg);
          return;
        }
        if (!res.ok) {
          const err = await res.json();
          setError(err?.error || 'Failed to reserve seats. Please try again.');
          setIsProcessing(false);
          return;
        }
      } catch (err) {
        console.warn('Reservation call failed, proceeding without reservation', err);
      }

      const response = await fetch('/api/create-dpo-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...paymentData,
          departureSeats: paymentData.departureSeats,
          returnSeats: paymentData.returnSeats,
        }),
      });
      const data = await response.json();
      if (data.url) {
        window.location.href = data.url;
      } else {
        setError(data.error || 'Failed to create DPO session. Please try again.');
        // release reservation if API indicates failure
        try {
          await fetch('/api/release-reservation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tripId: paymentData.tripId, reservedBy: paymentData.orderId }),
          });
        } catch (e) {
          console.warn('Failed to release reservations after DPO failure', e);
        }
        setIsProcessing(false);
      }
    } catch (err) {
      setError('An unexpected error occurred during payment processing');
      setIsProcessing(false);
      console.error('DPO payment initiation failed:', err);
    }
  };

  // Fallback to the DPO backup gateway after a Cybersource failure. Releases
  // the seats held under the failed Cybersource order and retries with a
  // fresh orderId so it cannot collide with the abandoned pending booking.
  const handleDpoFallback = () => {
    releasePayment('failed');
    const freshOrderId = Math.floor(100000 + Math.random() * 900000).toString();
    orderIdRef.current = freshOrderId;
    startDpoPayment({ ...bookingData, orderId: freshOrderId });
  };

  // up.complete() resolves with a JWT STRING (header.payload.signature), not a
  // parsed object — decode it before inspecting status/reason.
  const decodeCompleteResult = (result: any): any => {
    if (typeof result !== 'string') return result;
    const parts = result.split('.');
    if (parts.length !== 3) return result;
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      return JSON.parse(atob(padded));
    } catch {
      return result;
    }
  };

  const initializeUnifiedCheckout = async (captureContext: string, orderId: string) => {
    try {
      const w = window as any;
      if (typeof w.Accept !== 'function') {
        throw new Error('UPE_LIBRARY_MISSING');
      }
      console.log('[UPE] initializing Unified Checkout session');
      // Accept is a factory returning a Promise (NOT a constructor in this build)
      const accept = await withTimeout(Promise.resolve(w.Accept(captureContext)), 20000, 'UPE_INIT_TIMEOUT');
      const up = await withTimeout(Promise.resolve(accept.unifiedPayments()), 20000, 'UPE_INIT_TIMEOUT');
      upRef.current = up;
      console.log('[UPE] session ready, rendering payment options');

      setIsProcessing(false);
      setShowCheckout(true);
      setPaymentFormReady(false);
      // Let the containers become visible before the library measures them
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Watchdog: if the Cybersource UI renders nothing anywhere on the page
      // (blocked iframe, rejected origin, ...), fail visibly instead of
      // leaving a blank white box forever. Sidebar mode renders its UI in a
      // Cybersource-owned overlay, not necessarily inside our container, so
      // look document-wide for any Cybersource iframe.
      const renderWatchdog = setTimeout(() => {
        if (!cancelRejectRef.current) return; // show() already settled
        if (!cybersourceUiRendered()) {
          console.error('[UPE] payment UI did not render within 25s of show()');
          try { upRef.current?.hide?.(); } catch {}
          try { upRef.current?.dispose?.(); } catch {}
          releasePayment('failed');
          const reject = cancelRejectRef.current;
          cancelRejectRef.current = null;
          reject?.(new Error('UPE_RENDER_TIMEOUT'));
        }
      }, 25000);

      // Sidebar mode: only paymentSelection is allowed; the payment
      // screen opens as a Cybersource-hosted overlay.
      const tt = await new Promise((resolve, reject) => {
        cancelRejectRef.current = reject;
        up.show({
          containers: { paymentSelection: '#unified-checkout-buttons' },
        }).then(resolve).catch(reject);
      });
      clearTimeout(renderWatchdog);
      cancelRejectRef.current = null;
      setPaymentProcessing(true);
      const completeResponse = decodeCompleteResult(await up.complete(tt));
      console.log('Cybersource complete response:', JSON.stringify(completeResponse));

      // Only an explicit accept counts as paid. Declines, 3DS failures and
      // errors also resolve complete() — they must NOT be treated as success.
      const status = String(completeResponse?.status || completeResponse?.outcome || completeResponse?.decision || '').toUpperCase();
      const acceptedStatuses = ['AUTHORIZED', 'COMPLETED', 'CAPTURED', 'ACCEPT', 'ACCEPTED'];
      const errorInfo = completeResponse?.details?.errorInformation;
      const isAccepted = acceptedStatuses.includes(status) && !errorInfo;

      if (!isAccepted) {
        const reason =
          errorInfo?.reason ||
          completeResponse?.message ||
          completeResponse?.reason ||
          completeResponse?.reasonCode ||
          status ||
          'DECLINED';
        console.error('Payment declined by Cybersource:', status, reason);
        // Dismiss the Cybersource sidebar overlay so the decline message
        // underneath is actually visible.
        try { upRef.current?.hide?.(); } catch {}
        try { upRef.current?.dispose?.(); } catch {}
        releasePayment('failed');
        setPaymentProcessing(false);
        setError(`Your payment was declined (${reason}). No money was taken — please try a different card or contact support.`);
        setShowCheckout(false);
        setIsProcessing(false);
        return;
      }

      await verifyPayment(completeResponse, orderId);
    } catch (err: any) {
      cancelRejectRef.current = null;
      console.error('Unified Checkout Error:', err?.reason, err?.message, err);
      if (err?.message === 'CANCELLED_BY_USER') {
        setError('You cancelled the payment.');
      } else if (err?.message === 'UPE_RENDER_TIMEOUT') {
        setError('The secure payment form could not be loaded on this page. Please try again, or use the backup gateway below.');
        setDpoFallbackAvailable(true);
      } else if (err?.message === 'UPE_INIT_TIMEOUT' || err?.message === 'UPE_LIBRARY_MISSING') {
        setError('The payment provider is not responding. Please try again, or use the backup gateway below.');
        setDpoFallbackAvailable(true);
      } else {
        setError('Payment was cancelled or could not be completed. Please try again.');
      }
      releasePayment(err?.message === 'CANCELLED_BY_USER' ? 'cancelled' : 'failed');
      setPaymentProcessing(false);
      setShowCheckout(false);
      setIsProcessing(false);
    }
  };

  // Tell the backend the payment did not go through so the held seats are
  // released immediately instead of lingering until reservation expiry.
  const releasePayment = (status: 'cancelled' | 'failed') => {
    const orderId = orderIdRef.current || bookingData.orderId;
    if (!orderId) return;
    fetch('/api/unified-checkout-webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, status }),
    }).catch((err) => console.warn('Failed to release held seats:', err));
  };

  const handleConfirmCancel = () => {
    setConfirmCancel(false);
    if (cancelRejectRef.current) {
      // Cancel mid-checkout: tear down the Cybersource UI and reject the
      // pending show() promise so the flow lands in the catch handler.
      try { upRef.current?.hide?.(); } catch {}
      try { upRef.current?.dispose?.(); } catch {}
      cancelRejectRef.current(new Error('CANCELLED_BY_USER'));
      cancelRejectRef.current = null;
    } else {
      // Cancelled while the checkout was still loading.
      sessionCreatedRef.current = false;
      isProcessingRef.current = false;
      setIsProcessing(false);
      setError('You cancelled the payment.');
      releasePayment('cancelled');
    }
  };

  // While a payment is in progress, block every page interaction. Any click
  // outside the Cybersource UI asks the user whether they want to cancel, so
  // the payment can never be dismissed by an accidental click. Clicks inside
  // the Cybersource sidebar iframe never reach this page, and the in-page
  // payment buttons are explicitly allowed.
  const paymentLocked = (isProcessing || showCheckout) && !error;
  useEffect(() => {
    if (!paymentLocked) return;

    const isAllowed = (t: HTMLElement | null) =>
      !!t?.closest('#unified-checkout-buttons') ||
      !!t?.closest('#payment-cancel-confirm') ||
      !!t?.closest('#payment-cancel-backdrop');

    const onClick = (e: MouseEvent) => {
      if (isAllowed(e.target as HTMLElement)) return;
      e.preventDefault();
      e.stopPropagation();
      setConfirmCancel(true);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setConfirmCancel(true);
      }
    };

    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = '';
    };
  }, [paymentLocked]);

  const verifyPayment = async (paymentResult: any, orderId: string) => {
    setIsProcessing(true);
    setShowCheckout(false);
    try {
      const res = await fetch('/api/unified-checkout-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId,
          status: 'success',
          paymentResult,
        }),
      });

      if (res.ok) {
        window.location.href = `/payment/success?order_id=${orderId}`;
        return;
      }

      // Verification failed (declined by issuer, amount mismatch, gateway
      // unreachable...). Keep the customer on the page so they can retry
      // instead of stranding them on a dead-end failure page.
      const data = await res.json().catch(() => ({}));
      console.error('Payment verification failed:', res.status, data?.error);
      setError(
        `We could not confirm your payment (${data?.error || 'verification failed'}). ` +
        'If the payment was declined, no money was taken — you can try again with a different card. ' +
        'If money left your account, contact support with your booking reference.'
      );
      setPaymentProcessing(false);
      setIsProcessing(false);
    } catch (err) {
      setError('Failed to verify payment. Please try again, or contact support if the problem persists.');
      setPaymentProcessing(false);
      setIsProcessing(false);
    }
  };

  const debouncedCreateSession = useCallback(
    debounce(createSession, 1000),
    []
  );

  useEffect(() => {
    debouncedCreateSession(bookingData);
  }, [bookingData, debouncedCreateSession]);

  return (
    <div className="max-w-6xl mx-auto my-8 px-4">
      <div className="p-6 max-w-md mx-auto bg-white rounded-lg shadow-sm border border-gray-100">
        {paymentProcessing ? (
          <div className="flex flex-col items-center justify-center py-8">
            <Loader2 className="w-12 h-12 text-teal-600 animate-spin mb-4" />
            <p className="text-lg font-medium text-gray-800">
              Processing your payment...
            </p>
            <p className="text-sm text-gray-600 mt-2 text-center">
              Please do not close this window.
            </p>
          </div>
        ) : isProcessing && !showCheckout ? (
          <div className="flex flex-col items-center justify-center py-8">
            <Loader2 className="w-12 h-12 text-teal-600 animate-spin mb-4" />
            <p className="text-lg font-medium text-gray-800">
              Initializing payment gateway...
            </p>
            <p className="text-sm text-gray-600 mt-2 text-center">
              {stage}
            </p>
          </div>
        ) : error ? (
          <div className="text-center py-6">
            <div className="text-red-500 mb-4">
              <svg xmlns="http://www.w3.org/2000/svg" className="h-16 w-16 mx-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <h3 className="text-xl font-bold mt-2">Payment Failed</h3>
            </div>
            <p className="text-gray-700 mb-2">{error}</p>
            <div className="flex justify-center gap-3 mt-6">
              <button
                onClick={() => setShowPayment(false)}
                className="px-4 py-2 bg-gray-200 text-gray-800 rounded hover:bg-gray-300 transition-colors"
              >
                Go Back
              </button>
              <button
                onClick={() => window.location.reload()}
                className="px-4 py-2 bg-teal-600 text-white rounded hover:bg-teal-700 transition-colors"
              >
                Try Again
              </button>
            </div>
            {dpoFallbackAvailable && (
              <button
                onClick={handleDpoFallback}
                className="mt-3 px-4 py-2 w-full bg-amber-500 text-white rounded hover:bg-amber-600 transition-colors"
              >
                Pay with backup gateway instead
              </button>
            )}
          </div>
        ) : null}

        {/* Cybersource renders the payment-method buttons here; the form
            opens in a hosted sidebar overlay */}
        {showCheckout && !paymentFormReady && !error && (
          <div className="flex flex-col items-center justify-center py-6">
            <Loader2 className="w-8 h-8 text-teal-600 animate-spin mb-3" />
            <p className="text-sm text-gray-600 text-center">
              Loading secure payment form…
            </p>
          </div>
        )}
        <div
          id="unified-checkout-buttons"
          className={showCheckout ? 'block min-h-[60px]' : 'hidden'}
        />

      </div>

      {/* Cancel-payment confirmation */}
      {confirmCancel && (
        <div
          id="payment-cancel-backdrop"
          className="fixed inset-0 z-[99998] bg-black/50 flex items-center justify-center px-4"
          onClick={() => setConfirmCancel(false)}
        >
          <div
            id="payment-cancel-confirm"
            className="bg-white rounded-xl shadow-2xl max-w-sm w-full p-6 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-xl font-bold text-gray-900">Cancel payment?</h3>
            <p className="mt-3 text-gray-600">
              A payment is currently in progress. If you cancel now, this booking will not be paid and your seats may be released.
            </p>
            <div className="mt-6 flex flex-col gap-3">
              <button
                onClick={() => setConfirmCancel(false)}
                className="px-4 py-3 bg-teal-600 text-white rounded-lg hover:bg-teal-700 transition-colors font-semibold"
              >
                Continue Paying
              </button>
              <button
                onClick={handleConfirmCancel}
                className="px-4 py-3 bg-white text-red-600 border border-red-300 rounded-lg hover:bg-red-50 transition-colors font-semibold"
              >
                Yes, Cancel Payment
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}