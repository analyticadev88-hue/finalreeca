import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import * as reservationService from '@/lib/reservationService';
import { extractTransactionId, verifyWithCybersource } from '@/lib/cybersourceVerify';
import { releaseBookingSeats } from '@/lib/releaseBookingSeats';
import { resolveSeatSourceTripId } from '@/lib/tripParent';
import { sendCybersourcePaymentAlert } from '@/lib/cybersourcePaymentAlert';

const releaseTemporaryReservations = async (booking: { tripId: string; returnTripId?: string | null }, orderId: string) => {
  const tripIds = [booking.tripId, booking.returnTripId].filter((tripId): tripId is string => !!tripId);
  const seatSourceIds = await Promise.all(tripIds.map(resolveSeatSourceTripId));
  await Promise.all(
    Array.from(new Set(seatSourceIds)).map((tripId) =>
      reservationService.deleteReservationsByReservedBy(tripId, orderId)
    )
  );
};

// Browser-called confirmation endpoint (despite the legacy name, Cybersource
// itself does NOT call this — the real server-to-server notification webhook
// is /api/cybersource-webhook). The browser's message is never trusted: the
// booking is only marked paid after we confirm the transaction directly with
// Cybersource and the amount matches the booking.

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { orderId, paymentResult, status } = body;

    if (!orderId) {
      return NextResponse.json({ error: 'Order ID is required' }, { status: 400 });
    }

    const booking = await prisma.booking.findFirst({
      where: { orderId },
    });

    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    // Idempotent: a paid booking is never modified again — a forged
    // 'cancelled'/'failed' call must not be able to downgrade it.
    if (booking.paymentStatus === 'paid') {
      return NextResponse.json({ success: true, message: 'Payment already recorded' });
    }

    const outcome = String(status || '').toLowerCase();

    if (outcome === 'success') {
      const clientTransactionId = extractTransactionId(paymentResult);

      const verification = await verifyWithCybersource(clientTransactionId, orderId, booking.totalPrice);
      if (!verification.ok) {
        console.warn(`[WEBHOOK] Payment verification rejected for order ${orderId}: ${verification.reason}`);
        if (verification.retryable) {
          return NextResponse.json(
            { pending: true, error: verification.reason },
            { status: 202 }
          );
        }
        return NextResponse.json({ error: `Payment could not be verified: ${verification.reason}` }, { status: 402 });
      }

      const update = await prisma.booking.updateMany({
        where: { id: booking.id, paymentStatus: { not: 'paid' } },
        data: {
          paymentStatus: 'paid',
          paymentMode: 'Cybersource',
          transactionToken: verification.transactionId || clientTransactionId || undefined,
        },
      });
      if (update.count === 0) {
        return NextResponse.json({ success: true, message: 'Payment already recorded' });
      }

      // Seats are consumed by the paid booking — release the temporary holds.
      try {
        await releaseTemporaryReservations(booking, orderId);
      } catch (err: unknown) {
        console.warn('Failed to clean up seat reservations for order', orderId, err);
      }
      try {
        await sendCybersourcePaymentAlert(orderId, booking.totalPrice, 'paid', verification.status || 'AUTHORIZED');
      } catch (err: unknown) {
        console.error('[CYBS-CONFIRMATION] Failed to send payment alert email', { orderId, err });
      }

      return NextResponse.json({ success: true, message: 'Payment verified and recorded' });
    }

    if (outcome === 'cancelled' || outcome === 'failed') {
      const verification = await verifyWithCybersource(
        extractTransactionId(paymentResult),
        orderId,
        booking.totalPrice,
        'failure'
      );
      if (!verification.ok) {
        console.warn(`[WEBHOOK] Payment failure rejected for order ${orderId}: ${verification.reason}`);
        if (verification.retryable) {
          return NextResponse.json(
            { pending: true, error: verification.reason },
            { status: 202 }
          );
        }
        return NextResponse.json({ error: `Payment outcome could not be verified: ${verification.reason}` }, { status: 402 });
      }

      const update = await prisma.booking.updateMany({
        where: {
          id: booking.id,
          paymentStatus: { notIn: ['paid', 'Paid', 'failed', 'Failed', 'cancelled', 'Cancelled'] },
        },
        data: { paymentStatus: outcome },
      });
      if (update.count === 0) {
        return NextResponse.json({ success: true, message: 'Payment already recorded' });
      }
      // Free the seats the booking occupied — a failed/cancelled payment must
      // not keep holding seats on the bus.
      try {
        await releaseBookingSeats(booking);
      } catch (err: unknown) {
        console.warn('Failed to release booking seats for order', orderId, err);
      }
      try {
        await releaseTemporaryReservations(booking, orderId);
      } catch (err: unknown) {
        console.warn('Failed to clean up seat reservations for order', orderId, err);
      }
      try {
        await sendCybersourcePaymentAlert(orderId, booking.totalPrice, 'failed', verification.status || outcome.toUpperCase());
      } catch (err: unknown) {
        console.error('[CYBS-CONFIRMATION] Failed to send payment alert email', { orderId, err });
      }
      return NextResponse.json({ success: true, message: `Payment ${outcome}; seats released` });
    }

    return NextResponse.json({ error: 'Unknown payment outcome' }, { status: 400 });

  } catch (error: unknown) {
    console.error('Webhook processing error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
