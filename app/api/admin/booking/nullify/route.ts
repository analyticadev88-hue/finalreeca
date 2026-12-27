import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';
import { lockSeatSource } from '@/lib/tripParent';
import jwt from 'jsonwebtoken';

const JWT_SECRET = process.env.JWT_SECRET || 'changeme-in-production';

async function verifyConsultantAuth(request: NextRequest) {
  const token = request.cookies.get('consultant_token')?.value;
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET) as { id?: string };
    if (!payload.id) return null;
    return await prisma.consultant.findUnique({
      where: { id: payload.id },
      select: { id: true, name: true, email: true },
    });
  } catch {
    return null;
  }
}

function parseSeats(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return value.split(',').map((seat) => seat.trim()).filter(Boolean);
  }
}

export async function POST(request: NextRequest) {
  const auth = await verifyAdminAuth();
  const consultant = !auth.authorized ? await verifyConsultantAuth(request) : null;
  if (!auth.authorized && !consultant) {
    return NextResponse.json(
      { error: 'Unauthorized. Admin or consultant authentication required.' },
      { status: 401 }
    );
  }

  try {
    const body = await request.json();
    const bookingId = typeof body.bookingId === 'string' ? body.bookingId : '';
    if (!bookingId) {
      return NextResponse.json({ error: 'Missing bookingId' }, { status: 400 });
    }

    const result = await prisma.$transaction(async (tx) => {
      const initialBooking = await tx.booking.findUnique({
        where: { id: bookingId },
        select: { id: true, tripId: true, returnTripId: true, bookingStatus: true, nullifiedAt: true },
      });
      if (!initialBooking) throw new Error('BOOKING_NOT_FOUND');
      if (initialBooking.nullifiedAt || initialBooking.bookingStatus.toLowerCase() === 'nullified') {
        throw new Error('BOOKING_ALREADY_NULLIFIED');
      }

      const tripIds = [initialBooking.tripId, initialBooking.returnTripId].filter(
        (tripId): tripId is string => Boolean(tripId)
      );
      const trips = await tx.trip.findMany({
        where: { id: { in: tripIds } },
        select: { id: true, parentTripId: true },
      });
      if (trips.length !== tripIds.length) throw new Error('BOOKING_TRIP_NOT_FOUND');
      const seatSourceIds = Array.from(new Set(trips.map((trip) => trip.parentTripId || trip.id))).sort();
      for (const seatSourceId of seatSourceIds) await lockSeatSource(tx, seatSourceId);

      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { passengers: true },
      });
      if (!booking) throw new Error('BOOKING_NOT_FOUND');
      if (booking.nullifiedAt || booking.bookingStatus.toLowerCase() === 'nullified') {
        throw new Error('BOOKING_ALREADY_NULLIFIED');
      }
      if (booking.bookingStatus.toLowerCase() !== initialBooking.bookingStatus.toLowerCase()) {
        throw new Error('BOOKING_STATUS_CHANGED');
      }

      const departureSeats = parseSeats(booking.seats);
      const returnSeats = parseSeats(booking.returnSeats);
      const freeSeats = async (tripId: string, seatsToRemove: string[]) => {
        if (!seatsToRemove.length) return;
        const trip = await tx.trip.findUnique({
          where: { id: tripId },
          select: { id: true, parentTripId: true },
        });
        if (!trip) throw new Error(`TRIP_NOT_FOUND:${tripId}`);
        const seatSourceId = trip.parentTripId || trip.id;
        const source = await tx.trip.findUnique({ where: { id: seatSourceId } });
        if (!source) throw new Error(`SEAT_SOURCE_NOT_FOUND:${seatSourceId}`);

        const occupiedValue: unknown = source.occupiedSeats ? JSON.parse(source.occupiedSeats) : [];
        const occupied = Array.isArray(occupiedValue) ? occupiedValue.map(String) : [];
        const remaining = occupied.filter((seat) => !seatsToRemove.includes(seat));
        const temporaryLocks = source.tempLockedSeats
          ? source.tempLockedSeats.split(',').filter(Boolean).length
          : 0;
        await tx.trip.update({
          where: { id: seatSourceId },
          data: {
            occupiedSeats: JSON.stringify(remaining),
            availableSeats: Math.max(0, source.totalSeats - remaining.length - temporaryLocks),
          },
        });
      };

      await freeSeats(booking.tripId, departureSeats);
      if (booking.returnTripId) await freeSeats(booking.returnTripId, returnSeats);
      await tx.seatReservation.deleteMany({ where: { reservedBy: booking.orderId } });

      const archivedPassengers = booking.passengers.map((passenger) => ({
        tripId: passenger.tripId,
        firstName: passenger.firstName,
        lastName: passenger.lastName,
        seatNumber: passenger.seatNumber,
        title: passenger.title,
        isReturn: passenger.isReturn,
        boarded: passenger.boarded,
        hasInfant: passenger.hasInfant,
        infantBirthdate: passenger.infantBirthdate,
        infantName: passenger.infantName,
        infantPassportNumber: passenger.infantPassportNumber,
        birthdate: passenger.birthdate,
        passportNumber: passenger.passportNumber,
        type: passenger.type,
        nextOfKinName: passenger.nextOfKinName,
        nextOfKinPhone: passenger.nextOfKinPhone,
        phone: passenger.phone,
      }));

      await tx.passenger.deleteMany({ where: { bookingId } });
      const updatedBooking = await tx.booking.update({
        where: { id: bookingId },
        data: {
          bookingStatus: 'nullified',
          nullifiedAt: new Date(),
          nullifiedPassengers: archivedPassengers,
        },
      });

      return { booking: updatedBooking, departureSeats, returnSeats };
    });

    console.info(`[NULLIFY] Preserved booking ${result.booking.orderId} and freed its seats`);
    return NextResponse.json({
      success: true,
      message: `Booking ${result.booking.orderId} nullified and preserved for reinstatement`,
      freedSeats: { departure: result.departureSeats, return: result.returnSeats },
    });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'BOOKING_NOT_FOUND') {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }
    if (error instanceof Error && error.message === 'BOOKING_ALREADY_NULLIFIED') {
      return NextResponse.json({ error: 'Booking is already nullified' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'BOOKING_STATUS_CHANGED') {
      return NextResponse.json({ error: 'Booking status changed; refresh and try again' }, { status: 409 });
    }
    console.error('[NULLIFY] Error:', error);
    return NextResponse.json(
      { error: 'Server error', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
