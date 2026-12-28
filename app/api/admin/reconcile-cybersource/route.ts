import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';
import { verifyWithCybersource } from '@/lib/cybersourceVerify';
import * as reservationService from '@/lib/reservationService';
import { resolveSeatSourceTripId } from '@/lib/tripParent';
import { sendCybersourcePaymentAlert } from '@/lib/cybersourcePaymentAlert';

type ReconcileResult = {
  orderId: string;
  status: 'paid' | 'pending' | 'failed' | 'not_applicable';
  reason: string;
  gatewayStatus?: string;
  transactionId?: string;
  retryable?: boolean;
  actorName: string;
  actorEmail: string | null;
  expectedAmount: number;
};

export async function POST(request: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const adminUser = auth.session?.user;
  if (!adminUser) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { orderId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  const actorEmail = adminUser.email ?? null;
  const metadata = adminUser.user_metadata ?? {};
  const actorName =
    (typeof metadata.full_name === 'string' && metadata.full_name) ||
    (typeof metadata.name === 'string' && metadata.name) ||
    actorEmail ||
    'Admin';

  const bookings = orderId
    ? await prisma.booking.findMany({ where: { orderId }, take: 1 })
    : await prisma.booking.findMany({
        where: { paymentStatus: 'pending', paymentMode: 'Cybersource' },
        take: 100,
        orderBy: { createdAt: 'asc' },
      });
  if (orderId && bookings.length === 0) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  const results: ReconcileResult[] = [];

  for (const booking of bookings) {
    let result: ReconcileResult;
    let verification: Awaited<ReturnType<typeof verifyWithCybersource>> | null = null;

    if (booking.nullifiedAt || booking.bookingStatus.toLowerCase() === 'nullified') {
      result = {
        orderId: booking.orderId,
        status: 'not_applicable',
        reason: 'Booking is nullified; reinstate it before checking or changing its payment.',
        actorName,
        actorEmail,
        expectedAmount: booking.totalPrice,
      };
    } else if (booking.paymentStatus.toLowerCase() === 'paid') {
      result = {
        orderId: booking.orderId,
        status: 'paid',
        reason: 'Booking is already marked paid; no new CyberSource lookup was performed.',
        actorName,
        actorEmail,
        expectedAmount: booking.totalPrice,
      };
    } else if (booking.paymentMode.toLowerCase() !== 'cybersource') {
      result = {
        orderId: booking.orderId,
        status: 'not_applicable',
        reason: `Payment method is ${booking.paymentMode}; CyberSource check is not applicable.`,
        actorName,
        actorEmail,
        expectedAmount: booking.totalPrice,
      };
    } else {
      verification = await verifyWithCybersource(null, booking.orderId, booking.totalPrice);
      result = {
        orderId: booking.orderId,
        status: verification.ok ? 'paid' : verification.retryable ? 'pending' : 'failed',
        reason: verification.reason,
        gatewayStatus: verification.status,
        transactionId: verification.transactionId,
        retryable: verification.retryable,
        actorName,
        actorEmail,
        expectedAmount: booking.totalPrice,
      };
    }

    const audited = await prisma.$transaction(async (tx) => {
      let updateCount = 0;
      let finalResult = result;

      if (verification?.ok) {
        const update = await tx.booking.updateMany({
          where: {
            id: booking.id,
            paymentStatus: 'pending',
            nullifiedAt: null,
            bookingStatus: { notIn: ['cancelled', 'nullified'] },
          },
          data: {
            paymentStatus: 'paid',
            paymentMode: 'Cybersource',
            transactionToken: verification.transactionId || undefined,
          },
        });
        updateCount = update.count;
        if (update.count === 0) {
          const current = await tx.booking.findUnique({
            where: { id: booking.id },
            select: { paymentStatus: true, bookingStatus: true, nullifiedAt: true },
          });
          finalResult = current?.paymentStatus.toLowerCase() === 'paid'
            ? {
                ...result,
                status: 'paid',
                reason: 'CyberSource verified payment; booking was already updated by another process.',
              }
            : {
                ...result,
                status: 'not_applicable',
                reason: 'Booking changed or was nullified during verification; payment was not updated.',
              };
        }
      }

      await tx.paymentAudit.create({
        data: {
          bookingId: booking.id,
          action: 'cybersource_check',
          result: finalResult.status,
          reason: finalResult.reason,
          gatewayStatus: finalResult.gatewayStatus,
          transactionId: finalResult.transactionId,
          retryable: finalResult.retryable,
          expectedAmount: booking.totalPrice,
          actorId: adminUser.id,
          actorName,
          actorEmail,
        },
      });
      return { result: finalResult, updateCount };
    });

    result = audited.result;
    results.push(result);

    if (audited.updateCount > 0 && verification?.ok) {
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

      try {
        await sendCybersourcePaymentAlert(
          booking.orderId,
          booking.totalPrice,
          'paid',
          verification.status || 'AUTHORIZED'
        );
      } catch (error) {
        console.error('[CYBS-RECONCILE] Payment alert email failed', booking.orderId, error);
      }
    }
  }

  return NextResponse.json({
    checked: results.length,
    paid: results.filter((item) => item.status === 'paid').length,
    pending: results.filter((item) => item.status === 'pending').length,
    failed: results.filter((item) => item.status === 'failed').length,
    notApplicable: results.filter((item) => item.status === 'not_applicable').length,
    results,
  });
}
