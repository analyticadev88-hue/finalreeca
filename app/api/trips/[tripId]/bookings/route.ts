// app/api/trips/[tripId]/bookings/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

export async function GET(request: NextRequest, { params }: { params: Promise<{ tripId: string }> }) {
  try {
    const { tripId } = await params;

    if (!tripId) {
      return NextResponse.json({ error: 'Trip ID is required' }, { status: 400 });
    }

    console.log(`Fetching bookings for trip ID: ${tripId}`);

    const trip = await prisma.trip.findUnique({
      where: { id: tripId }
    });

    if (!trip) {
      return NextResponse.json({ error: 'Trip not found' }, { status: 404 });
    }

    // Resolve seat source (parent trip if linked)
    const seatSourceId = trip.parentTripId || tripId;
    const seatSource = seatSourceId !== tripId
      ? await prisma.trip.findUnique({ where: { id: seatSourceId } })
      : trip;

    // The seat source, its direct segments, and a requested segment all share
    // the same seat inventory.
    const childTrips = await prisma.trip.findMany({
      where: {
        parentTripId: seatSourceId,
      },
      select: { id: true },
    });
    const relevantTripIds = Array.from(new Set([
      tripId,
      seatSourceId,
      ...childTrips.map((child) => child.id),
    ]));

    const passengers = await prisma.passenger.findMany({
      where: {
        tripId: { in: relevantTripIds },
        booking: {
          nullifiedAt: null,
          bookingStatus: { in: ['confirmed', 'Confirmed', 'completed', 'Completed', 'pending', 'Pending'] },
          OR: [
            { paymentStatus: { in: ['paid', 'Paid', 'pending', 'Pending'] } },
            { reinstatedAt: { not: null } },
          ],
        },
      },
      select: {
        bookingId: true,
        id: true,
        tripId: true,
        seatNumber: true,
      },
    });
    const bookingsById = new Map<string, { id: string; passengers: typeof passengers }>();
    for (const passenger of passengers) {
      const booking = bookingsById.get(passenger.bookingId) || {
        id: passenger.bookingId,
        passengers: [],
      };
      booking.passengers.push(passenger);
      bookingsById.set(passenger.bookingId, booking);
    }
    const bookings = Array.from(bookingsById.values());

    console.log(`Found ${passengers.length} active passenger seats for trip ID: ${tripId} (including shared segments)`);

    // Fetch reserved seats from seat source trip
    const reservations = await prisma.seatReservation.findMany({
      where: { tripId: seatSourceId, expiresAt: { gt: new Date() } },
    });
    const reservedSeatNumbers = reservations.map(r => r.seatNumber);

    const tempLockedSeats = seatSource?.tempLockedSeats ? seatSource.tempLockedSeats.split(',').filter(Boolean) : [];
    const totalBookedSeats = passengers.length;

    return NextResponse.json({
      bookings,
      trip: {
        ...trip,
        totalSeats: seatSource?.totalSeats || trip.totalSeats,
        occupiedSeats: seatSource?.occupiedSeats || trip.occupiedSeats,
        tempLockedSeats: seatSource?.tempLockedSeats || trip.tempLockedSeats,
        availableSeats: seatSource?.availableSeats || trip.availableSeats,
      },
      reservedSeatNumbers,
      totalBookings: bookings.length,
      totalBookedSeats,
      totalLockedSeats: tempLockedSeats.length,
      totalOccupied: totalBookedSeats + tempLockedSeats.length,
      lockedSeatNumbers: tempLockedSeats,
      parentTripId: trip.parentTripId,
    });
  } catch (error) {
    console.error('Error fetching trip bookings:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
