'use client';
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

// Human-friendly wording for common Cybersource decline reasons
const REASON_MESSAGES: Record<string, string> = {
  EXPIRED_CARD: 'Your card has expired. Please use a different card.',
  INSUFFICIENT_FUND: 'Your card was declined due to insufficient funds.',
  INSUFFICIENT_FUNDS: 'Your card was declined due to insufficient funds.',
  DECLINED: 'Your card was declined by the issuing bank.',
  CVV_MISMATCH: 'The card security code (CVV) did not match. Please check and try again.',
  INVALID_CARD: 'The card number is invalid. Please check and try again.',
  PROCESSOR_DECLINED: 'The payment was declined by the processor.',
};

function PaymentFailedContent() {
  const searchParams = useSearchParams();
  const reason = searchParams.get('reason') || '';
  const friendly = REASON_MESSAGES[reason.toUpperCase()];

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-gray-50 px-4">
      <div className="bg-white p-8 rounded-lg shadow-lg text-center max-w-md">
        <h1 className="text-2xl font-bold text-red-600 mb-4">Payment Failed</h1>
        <p className="mb-2 text-gray-700">
          {friendly || 'Unfortunately, your payment could not be processed.'}
        </p>
        <p className="mb-6 text-sm text-gray-500">
          No money was taken. You can try again with a different card, or contact support if the problem persists.
        </p>
        <Link href="/">
          <span className="inline-block bg-teal-600 text-white px-6 py-3 rounded hover:bg-teal-700 transition font-semibold">
            Try Again
          </span>
        </Link>
      </div>
    </div>
  );
}

export default function PaymentFailed() {
  return (
    <Suspense>
      <PaymentFailedContent />
    </Suspense>
  );
}
