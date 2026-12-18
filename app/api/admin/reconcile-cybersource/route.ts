import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';
import { verifyWithCybersource } from '@/lib/cybersourceVerify';
import * as reservationService from '@/lib/reservationService';
import { resolveSeatSourceTripId } from '@/lib/tripParent';

export async function POST(request: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';

  const bookings = await prisma.booking.findMany({
    where: {
      paymentStatus: 'pending',
      ...(orderId ? { orderId } : { paymentMode: 'Cybersource' }),
    },
    take: orderId ? 1 : 100,
  });

  const results: Array<{
    orderId: string;
    status: 'paid' | 'pending' | 'failed';
    reason: string;
  }> = [];

  for (const booking of bookings) {
    const verification = await verifyWithCybersource(null, booking.orderId, booking.totalPrice);
    console.log('[CYBS-RECONCILE] Booking check', {
      orderId: booking.orderId,
      paymentMode: booking.paymentMode,
      result: verification.ok ? 'paid' : 'not_paid',
      reason: verification.reason,
      transactionId: verification.transactionId,
      status: verification.status,
      retryable: verification.retryable,
    });

    if (!verification.ok) {
      results.push({
        orderId: booking.orderId,
        status: verification.retryable ? 'pending' : 'failed',
        reason: verification.reason,
      });
      continue;
    }

    const update = await prisma.booking.updateMany({
      where: { id: booking.id, paymentStatus: 'pending' },
      data: {
        paymentStatus: 'paid',
        paymentMode: 'Cybersource',
        transactionToken: verification.transactionId || undefined,
      },
    });

    if (update.count === 0) {
      results.push({
        orderId: booking.orderId,
        status: 'paid',
        reason: 'Already confirmed',
      });
      continue;
    }

    const tripIds = [booking.tripId, booking.returnTripId].filter((id): id is string => !!id);
    const seatSourceIds = await Promise.all(tripIds.map(resolveSeatSourceTripId));
    await Promise.all(
      Array.from(new Set(seatSourceIds)).map((tripId) =>
        reservationService.deleteReservationsByReservedBy(tripId, booking.orderId)
      )
    );

    try {
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://reecabus.co.bw';
      await fetch(`${appUrl.replace(/\/$/, '')}/api/send-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: booking.orderId, email: booking.userEmail }),
      });
    } catch (error) {
      console.warn('[CYBS-RECONCILE] Ticket email failed', booking.orderId, error);
    }

    results.push({
      orderId: booking.orderId,
      status: 'paid',
      reason: verification.reason,
    });
  }

  return NextResponse.json({
    checked: results.length,
    paid: results.filter((item) => item.status === 'paid').length,
    pending: results.filter((item) => item.status === 'pending').length,
    failed: results.filter((item) => item.status === 'failed').length,
    results,
  });
}
