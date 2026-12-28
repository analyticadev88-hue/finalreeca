import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import * as reservationService from '@/lib/reservationService';
import { verifyWithCybersource } from '@/lib/cybersourceVerify';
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const firstString = (...values: unknown[]): string | null =>
  values.find((value): value is string => typeof value === 'string' && value.length > 0) || null;

// Real server-to-server notification webhook registered with Cybersource
// (see scripts/register-cybersource-webhook.mjs). Cybersource calls this when
// a payment reaches a final state — even if the customer closed the browser
// before the on-page confirmation ran, the booking still gets fulfilled here.
//
// Two layers of trust:
//  1. Optional signature check (x-cybsignature, HMAC-SHA256 with the shared
//     secret configured at registration / CYBERSOURCE_WEBHOOK_SECRET).
//  2. Regardless of the signature, the notification is treated only as a
//     hint: the transaction is independently re-verified against Cybersource's
//     API before any booking is marked paid.

const verifySignature = (rawBody: string, signatureHeader: string | null): boolean => {
  const secret = process.env.CYBERSOURCE_WEBHOOK_SECRET;
  if (!signatureHeader) {
    // The subscription may be configured for unsigned delivery ("No Auth" in
    // the Business Center). Accept it: the notification is only a hint — the
    // transaction is always re-verified against Cybersource's API before any
    // booking is marked paid, so an unsigned (even forged) notification
    // cannot cause a false fulfillment.
    console.warn('[CYBS-WEBHOOK] Unsigned notification received — relying on Cybersource API re-verification');
    return true;
  }
  if (!secret) {
    console.warn('[CYBS-WEBHOOK] CYBERSOURCE_WEBHOOK_SECRET not set — cannot validate signature; relying on Cybersource API re-verification');
    return true;
  }
  // Header format: "v1=<base64 hmac>" (possibly with other comma-separated parts)
  const v1 = signatureHeader.split(',').map(p => p.trim()).find(p => p.startsWith('v1='));
  if (!v1) return false;
  const received = v1.slice(3);
  // The shared secret may be configured raw or base64-encoded — accept an
  // HMAC computed with either form.
  const keys: (string | Buffer)[] = [secret];
  try {
    const decoded = Buffer.from(secret, 'base64');
    if (decoded.length > 0) keys.push(decoded);
  } catch {}
  return keys.some(key => {
    const expected = crypto.createHmac('sha256', key).update(rawBody, 'utf8').digest('base64');
    try {
      return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
    } catch {
      return false;
    }
  });
};

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();

    if (!verifySignature(rawBody, request.headers.get('x-cybsignature'))) {
      console.warn('[CYBS-WEBHOOK] Rejected notification with invalid signature');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    let parsedNotification: unknown;
    try {
      parsedNotification = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const notification = isRecord(parsedNotification) ? parsedNotification : {};
    const content = isRecord(notification.content) ? notification.content : notification;
    const clientReference = isRecord(content.clientReferenceInformation)
      ? content.clientReferenceInformation
      : {};
    const orderInformation = isRecord(content.orderInformation) ? content.orderInformation : {};
    // Field names differ between classic PTS notifications and Unified
    // Checkout (uc.orders.transactionresults) payloads — accept both shapes.
    const transactionId = firstString(content.id, content.transactionId, orderInformation.transactionId);
    const orderId = firstString(
      clientReference.code,
      content.clientReference,
      content.merchantReference
    );
    const notifiedStatus = firstString(content.status, content.transactionStatus)?.toUpperCase() || '';
    const notificationType = firstString(notification.notificationType, notification.eventType) || 'unknown';

    console.log(`[CYBS-WEBHOOK] Notification: type=${notificationType} order=${orderId} tx=${transactionId} status=${notifiedStatus}`);
    if (!orderId) {
      // Not one of ours (or no reference) — acknowledge so Cybersource does
      // not retry, but do nothing.
      return NextResponse.json({ received: true });
    }

    const booking = await prisma.booking.findFirst({ where: { orderId } });
    if (!booking) {
      console.warn(`[CYBS-WEBHOOK] No booking found for order ${orderId}`);
      return NextResponse.json({ received: true });
    }

    if (booking.paymentStatus === 'paid') {
      return NextResponse.json({ received: true, message: 'Already recorded' });
    }

    // Final failure states: mark the booking failed and free its seats so a
    // declined payment never keeps holding seats on the bus — even if the
    // customer closed the browser before the on-page flow could report it.
    const failureStates = ['DECLINED', 'CANCELLED', 'FAILED', 'EXPIRED', 'VOIDED', 'REVERSED'];
    if (failureStates.includes(notifiedStatus)) {
      const verification = await verifyWithCybersource(transactionId, orderId, booking.totalPrice, 'failure');
      if (!verification.ok || !failureStates.includes(verification.status || '')) {
        console.warn(`[CYBS-WEBHOOK] Failure notification rejected for order ${orderId}: ${verification.reason}`);
        if (verification.retryable) {
          return NextResponse.json({ error: 'Transaction is not available yet' }, { status: 503 });
        }
        return NextResponse.json({ received: true });
      }

      const update = await prisma.booking.updateMany({
        where: {
          id: booking.id,
          paymentStatus: { notIn: ['paid', 'Paid', 'failed', 'Failed', 'cancelled', 'Cancelled'] },
        },
        data: { paymentStatus: 'failed' },
      });
      if (update.count === 0) return NextResponse.json({ received: true, message: 'Already recorded' });
      try {
        await releaseBookingSeats(booking);
      } catch (err: unknown) {
        console.warn('[CYBS-WEBHOOK] Failed to release booking seats for order', orderId, err);
      }
      try {
        await releaseTemporaryReservations(booking, orderId);
      } catch (err: unknown) {
        console.warn('[CYBS-WEBHOOK] Failed to clean up seat reservations for order', orderId, err);
      }
      try {
        await sendCybersourcePaymentAlert(orderId, booking.totalPrice, 'failed', verification.status || notifiedStatus);
      } catch (err: unknown) {
        console.error('[CYBS-WEBHOOK] Failed to send payment alert email', { orderId, err });
      }
      return NextResponse.json({ received: true });
    }

    // Only successful final states are candidates for fulfillment; anything
    // else is just acknowledged.
    const successStates = ['AUTHORIZED', 'CAPTURED'];
    if (!successStates.includes(notifiedStatus)) {
      return NextResponse.json({ received: true });
    }

    // Never trust the notification body — confirm with Cybersource directly.
    const verification = await verifyWithCybersource(transactionId, orderId, booking.totalPrice);
    if (!verification.ok) {
      console.warn(`[CYBS-WEBHOOK] Verification rejected for order ${orderId}: ${verification.reason}`);
      if (verification.retryable) {
        return NextResponse.json({ error: 'Transaction is not available yet' }, { status: 503 });
      }
      return NextResponse.json({ received: true });
    }

    const update = await prisma.booking.updateMany({
      where: { id: booking.id, paymentStatus: { not: 'paid' } },
      data: {
        paymentStatus: 'paid',
        paymentMode: 'Cybersource',
        transactionToken: verification.transactionId || transactionId || undefined,
      },
    });
    if (update.count === 0) return NextResponse.json({ received: true, message: 'Already recorded' });

    try {
      await releaseTemporaryReservations(booking, orderId);
    } catch (err: unknown) {
      console.warn('[CYBS-WEBHOOK] Failed to clean up seat reservations for order', orderId, err);
    }

    // The customer may have closed the browser before the on-page flow could
    // send their ticket — email it now (best-effort).
    try {
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://reecabus.co.bw';
      await fetch(`${appUrl.replace(/\/$/, '')}/api/send-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, email: booking.userEmail }),
      });
    } catch (err: unknown) {
      console.warn(
        '[CYBS-WEBHOOK] Ticket email failed for order',
        orderId,
        err instanceof Error ? err.message : err
      );
    }

    try {
      await sendCybersourcePaymentAlert(orderId, booking.totalPrice, 'paid', verification.status || notifiedStatus);
    } catch (err: unknown) {
      console.error('[CYBS-WEBHOOK] Failed to send payment alert email', { orderId, err });
    }

    console.log(`[CYBS-WEBHOOK] Order ${orderId} marked paid via Cybersource notification`);
    return NextResponse.json({ received: true });

  } catch (error: unknown) {
    console.error('[CYBS-WEBHOOK] Processing error:', error);
    // 500 tells Cybersource to retry the notification later.
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
