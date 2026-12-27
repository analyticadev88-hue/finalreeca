import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';

export async function GET(request: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const orderId = new URL(request.url).searchParams.get('orderId')?.trim();
  if (!orderId) {
    return NextResponse.json({ error: 'Booking reference is required' }, { status: 400 });
  }

  const booking = await prisma.booking.findUnique({
    where: { orderId },
    select: { id: true, paymentStatus: true, paymentMode: true },
  });
  if (!booking) {
    return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  }

  const audit = await prisma.paymentAudit.findMany({
    where: { bookingId: booking.id },
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: {
      id: true,
      action: true,
      result: true,
      reason: true,
      gatewayStatus: true,
      transactionId: true,
      retryable: true,
      expectedAmount: true,
      actorId: true,
      actorName: true,
      actorEmail: true,
      createdAt: true,
    },
  });

  return NextResponse.json({
    paymentStatus: booking.paymentStatus,
    paymentMethod: booking.paymentMode,
    audit,
  });
}
