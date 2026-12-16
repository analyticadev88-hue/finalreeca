import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import * as reservationService from '@/lib/reservationService';
import { verifyWithCybersource } from '@/lib/cybersourceVerify';
import { releaseBookingSeats } from '@/lib/releaseBookingSeats';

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

    let notification: any;
    try {
      notification = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const content = notification?.content || notification || {};
    // Field names differ between classic PTS notifications and Unified
    // Checkout (uc.orders.transactionresults) payloads — accept both shapes.
    const transactionId: string | null =
      content?.id || content?.transactionId || content?.orderInformation?.transactionId || null;
    const orderId: string | null =
      content?.clientReferenceInformation?.code ||
      content?.clientReference ||
      content?.merchantReference ||
      null;
    const notifiedStatus = String(content?.status || content?.transactionStatus || '').toUpperCase();

    console.log(`[CYBS-WEBHOOK] Notification: type=${notification?.notificationType || notification?.eventType} order=${orderId} tx=${transactionId} status=${notifiedStatus}`);
    console.log('[CYBS-WEBHOOK] Raw payload:', rawBody.slice(0, 2000));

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
      await prisma.booking.update({
        where: { id: booking.id },
        data: { paymentStatus: 'failed' },
      });
      try {
        await releaseBookingSeats(booking);
      } catch (err: any) {
        console.warn('[CYBS-WEBHOOK] Failed to release booking seats for order', orderId, err);
      }
      try {
        await reservationService.deleteReservationsByReservedBy(booking.tripId, orderId);
      } catch (err: any) {
        console.warn('[CYBS-WEBHOOK] Failed to clean up seat reservations for order', orderId, err);
      }
      return NextResponse.json({ received: true });
    }

    // Only successful final states are candidates for fulfillment; anything
    // else is just acknowledged.
    const successStates = ['AUTHORIZED', 'CAPTURED', 'PENDING_REVIEW', 'AUTHORIZED_PENDING_REVIEW'];
    if (!successStates.includes(notifiedStatus)) {
      return NextResponse.json({ received: true });
    }

    // Never trust the notification body — confirm with Cybersource directly.
    const verification = await verifyWithCybersource(transactionId, orderId, booking.totalPrice);
    if (!verification.ok) {
      console.warn(`[CYBS-WEBHOOK] Verification rejected for order ${orderId}: ${verification.reason}`);
      return NextResponse.json({ received: true });
    }

    await prisma.booking.update({
      where: { id: booking.id },
      data: {
        paymentStatus: 'paid',
        paymentMode: 'Cybersource',
        transactionToken: verification.transactionId || transactionId || undefined,
      },
    });

    try {
      await reservationService.deleteReservationsByReservedBy(booking.tripId, orderId);
    } catch (err: any) {
      console.warn('[CYBS-WEBHOOK] Failed to clean up seat reservations for order', orderId, err);
    }

    // The customer may have closed the browser before the on-page flow could
    // send their ticket — email it now (best-effort).
    try {
      const origin = request.headers.get('origin') || process.env.NEXT_PUBLIC_APP_URL || 'https://reecabus.co.bw';
      await fetch(`${origin.replace(/\/$/, '')}/api/send-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, email: booking.userEmail }),
      });
    } catch (err: any) {
      console.warn('[CYBS-WEBHOOK] Ticket email failed for order', orderId, err?.message || err);
    }

    console.log(`[CYBS-WEBHOOK] Order ${orderId} marked paid via Cybersource notification`);
    return NextResponse.json({ received: true });

  } catch (error: any) {
    console.error('[CYBS-WEBHOOK] Processing error:', error);
    // 500 tells Cybersource to retry the notification later.
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
