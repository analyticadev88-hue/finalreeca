import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';

export async function POST(request: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const adminUser = auth.session?.user;
  if (!adminUser) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const segments = request.nextUrl.pathname.split('/');
  const orderId = segments[segments.indexOf('booking') + 1];
  const body = await request.json().catch(() => ({}));
  if (!orderId || typeof body.paymentStatus !== 'string' || body.paymentStatus.toLowerCase() !== 'paid') {
    return NextResponse.json({ error: 'A booking reference and Paid status are required' }, { status: 400 });
  }

  const actorEmail = adminUser.email ?? null;
  const metadata = adminUser.user_metadata ?? {};
  const actorName =
    (typeof metadata?.full_name === 'string' && metadata.full_name) ||
    (typeof metadata?.name === 'string' && metadata.name) ||
    actorEmail ||
    'Admin';

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { orderId },
        select: { id: true, paymentStatus: true, nullifiedAt: true, totalPrice: true },
      });
      if (!booking) return { kind: 'not_found' as const };
      if (booking.nullifiedAt) return { kind: 'nullified' as const };
      if (booking.paymentStatus.toLowerCase() === 'paid') return { kind: 'already_paid' as const };

      const updated = await tx.booking.updateMany({
        where: { id: booking.id, nullifiedAt: null, paymentStatus: { not: 'paid' } },
        data: { paymentStatus: 'Paid', bookingStatus: 'confirmed' },
      });
      if (updated.count === 0) return { kind: 'changed' as const };

      const audit = await tx.paymentAudit.create({
        data: {
          bookingId: booking.id,
          action: 'manual_mark_paid',
          result: 'paid',
          reason: 'Manually marked as paid by an admin.',
          expectedAmount: booking.totalPrice,
          actorId: adminUser.id,
          actorName,
          actorEmail,
        },
      });
      return { kind: 'marked_paid' as const, audit };
    });

    if (outcome.kind === 'not_found') {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }
    if (outcome.kind === 'nullified') {
      return NextResponse.json({ error: 'Reinstate this booking before marking it paid' }, { status: 409 });
    }
    if (outcome.kind === 'already_paid') {
      return NextResponse.json({ error: 'Booking is already marked paid' }, { status: 409 });
    }
    if (outcome.kind === 'changed') {
      return NextResponse.json({ error: 'Booking changed while updating payment; refresh and retry' }, { status: 409 });
    }

    return NextResponse.json({ success: true, audit: outcome.audit });
  } catch (error: unknown) {
    console.error('[PAYMENT-AUDIT] Failed to mark booking paid', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to update payment status' },
      { status: 500 }
    );
  }
}
