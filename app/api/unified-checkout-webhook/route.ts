import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import * as reservationService from '@/lib/reservationService';
import { extractTransactionId, verifyWithCybersource } from '@/lib/cybersourceVerify';
import { releaseBookingSeats } from '@/lib/releaseBookingSeats';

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
        return NextResponse.json({ error: `Payment could not be verified: ${verification.reason}` }, { status: 402 });
      }

      await prisma.booking.update({
        where: { id: booking.id },
        data: {
          paymentStatus: 'paid',
          paymentMode: 'Cybersource',
          transactionToken: verification.transactionId || clientTransactionId || undefined,
        },
      });

      // Seats are consumed by the paid booking — release the temporary holds.
      try {
        await reservationService.deleteReservationsByReservedBy(booking.tripId, orderId);
      } catch (err: any) {
        console.warn('Failed to clean up seat reservations for order', orderId, err);
      }

      return NextResponse.json({ success: true, message: 'Payment verified and recorded' });
    }

    if (outcome === 'cancelled' || outcome === 'failed') {
      await prisma.booking.update({
        where: { id: booking.id },
        data: { paymentStatus: outcome },
      });
      // Free the seats the booking occupied — a failed/cancelled payment must
      // not keep holding seats on the bus.
      try {
        await releaseBookingSeats(booking);
      } catch (err: any) {
        console.warn('Failed to release booking seats for order', orderId, err);
      }
      try {
        await reservationService.deleteReservationsByReservedBy(booking.tripId, orderId);
      } catch (err: any) {
        console.warn('Failed to clean up seat reservations for order', orderId, err);
      }
      return NextResponse.json({ success: true, message: `Payment ${outcome}; seats released` });
    }

    return NextResponse.json({ error: 'Unknown payment outcome' }, { status: 400 });

  } catch (error: any) {
    console.error('Webhook processing error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
