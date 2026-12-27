import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';
import { lockSeatSource } from '@/lib/tripParent';

type PassengerArchive = {
  tripId: string;
  firstName: string;
  lastName: string;
  seatNumber: string;
  title: string;
  isReturn: boolean;
  boarded: boolean;
  hasInfant: boolean;
  infantBirthdate: string | null;
  infantName: string | null;
  infantPassportNumber: string | null;
  birthdate: string | null;
  passportNumber: string | null;
  type: string | null;
  nextOfKinName: string | null;
  nextOfKinPhone: string | null;
  phone: string | null;
};

type Leg = {
  name: 'departure' | 'return';
  tripId: string;
  oldSeats: string[];
  requestedSeats: string[];
};

function parseSeats(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return value.split(',').map((seat) => seat.trim()).filter(Boolean);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArchivedPassengers(value: unknown): PassengerArchive[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is PassengerArchive => {
    if (!isRecord(item)) return false;
    return typeof item.tripId === 'string'
      && typeof item.firstName === 'string'
      && typeof item.lastName === 'string'
      && typeof item.seatNumber === 'string'
      && typeof item.title === 'string'
      && typeof item.isReturn === 'boolean';
  }).map((item) => ({
    tripId: item.tripId,
    firstName: item.firstName,
    lastName: item.lastName,
    seatNumber: item.seatNumber,
    title: item.title,
    isReturn: item.isReturn,
    boarded: item.boarded === true,
    hasInfant: item.hasInfant === true,
    infantBirthdate: typeof item.infantBirthdate === 'string' ? item.infantBirthdate : null,
    infantName: typeof item.infantName === 'string' ? item.infantName : null,
    infantPassportNumber: typeof item.infantPassportNumber === 'string' ? item.infantPassportNumber : null,
    birthdate: typeof item.birthdate === 'string' ? item.birthdate : null,
    passportNumber: typeof item.passportNumber === 'string' ? item.passportNumber : null,
    type: typeof item.type === 'string' ? item.type : null,
    nextOfKinName: typeof item.nextOfKinName === 'string' ? item.nextOfKinName : null,
    nextOfKinPhone: typeof item.nextOfKinPhone === 'string' ? item.nextOfKinPhone : null,
    phone: typeof item.phone === 'string' ? item.phone : null,
  }));
}

function generateSeatIds(totalSeats: number, replacementVehicles: string | null): string[] {
  if (replacementVehicles) {
    try {
      const vehicles: unknown = JSON.parse(replacementVehicles);
      if (Array.isArray(vehicles)) {
        const ids = vehicles
          .filter(isRecord)
          .map((vehicle) => vehicle.id)
          .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number');
        if (ids.length > 0) {
          return ids.flatMap((id) => [
            `V${id}-1A`, `V${id}-1B`,
            ...[2, 3, 4].flatMap((row) => ['A', 'B', 'C', 'D'].map((position) => `V${id}-${row}${position}`)),
          ]);
        }
      }
    } catch {
      console.warn('[REINSTATE] Could not parse replacement vehicle seat layout');
    }
  }
  return Array.from({ length: totalSeats }, (_, index) => String(index + 1));
}

function orderedPassengers<T extends { seatNumber: string }>(passengers: T[], seats: string[]): T[] {
  const order = new Map(seats.map((seat, index) => [seat, index]));
  return [...passengers].sort((a, b) =>
    (order.get(a.seatNumber) ?? Number.MAX_SAFE_INTEGER) -
    (order.get(b.seatNumber) ?? Number.MAX_SAFE_INTEGER)
  );
}

export async function POST(request: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const bookingId = typeof body.bookingId === 'string' ? body.bookingId : '';
    if (!bookingId) {
      return NextResponse.json({ error: 'Booking ID is required' }, { status: 400 });
    }

    const result = await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: { passengers: true },
      });
      if (!booking) return { kind: 'not_found' as const };
      const priorStatus = booking.bookingStatus.toLowerCase();
      if (
        priorStatus !== 'cancelled' &&
        priorStatus !== 'nullified' &&
        booking.nullifiedAt === null
      ) {
        return { kind: 'not_reinstatable' as const };
      }

      const archived = parseArchivedPassengers(booking.nullifiedPassengers);
      const originalDepartureSeats = parseSeats(booking.seats);
      const originalReturnSeats = parseSeats(booking.returnSeats);
      const passengerRecords = booking.passengers.length > 0
        ? booking.passengers.map((passenger) => ({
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
          }))
        : archived;

      if (!passengerRecords.length) return { kind: 'passenger_data_missing' as const };
      const requestedDepartureSeats = Array.isArray(body.departureSeats)
        ? body.departureSeats.filter((seat: unknown): seat is string => typeof seat === 'string')
        : originalDepartureSeats;
      const requestedReturnSeats = Array.isArray(body.returnSeats)
        ? body.returnSeats.filter((seat: unknown): seat is string => typeof seat === 'string')
        : originalReturnSeats;
      if (
        requestedDepartureSeats.length !== originalDepartureSeats.length ||
        requestedReturnSeats.length !== originalReturnSeats.length ||
        new Set(requestedDepartureSeats).size !== requestedDepartureSeats.length ||
        new Set(requestedReturnSeats).size !== requestedReturnSeats.length
      ) {
        return { kind: 'invalid_seats' as const };
      }

      const legs: Leg[] = [
        {
          name: 'departure',
          tripId: booking.tripId,
          oldSeats: originalDepartureSeats,
          requestedSeats: requestedDepartureSeats,
        },
        ...(booking.returnTripId ? [{
          name: 'return' as const,
          tripId: booking.returnTripId,
          oldSeats: originalReturnSeats,
          requestedSeats: requestedReturnSeats,
        }] : []),
      ];

      const legSources = await Promise.all(legs.map(async (leg) => {
        const trip = await tx.trip.findUnique({
          where: { id: leg.tripId },
          select: { id: true, parentTripId: true },
        });
        if (!trip) throw new Error(`TRIP_NOT_FOUND:${leg.tripId}`);
        const sourceId = trip.parentTripId || trip.id;
        const source = await tx.trip.findUnique({ where: { id: sourceId } });
        if (!source) throw new Error(`SEAT_SOURCE_NOT_FOUND:${sourceId}`);
        const children = await tx.trip.findMany({
          where: { parentTripId: sourceId },
          select: { id: true },
        });
        return { leg, sourceId, source, tripIds: [sourceId, ...children.map((child) => child.id)] };
      }));
      if (legSources.some(({ leg, source }) => {
        const validSeats = new Set(generateSeatIds(source.totalSeats, source.replacementVehicles));
        return leg.requestedSeats.some((seat) => !validSeats.has(seat));
      })) {
        return { kind: 'invalid_seats' as const };
      }
      for (const sourceId of Array.from(new Set(legSources.map((entry) => entry.sourceId))).sort()) {
        await lockSeatSource(tx, sourceId);
      }
      for (const entry of legSources) {
        const refreshedSource = await tx.trip.findUnique({ where: { id: entry.sourceId } });
        if (!refreshedSource) throw new Error(`SEAT_SOURCE_NOT_FOUND:${entry.sourceId}`);
        entry.source = refreshedSource;
      }
      const currentBooking = await tx.booking.findUnique({
        where: { id: booking.id },
        select: { bookingStatus: true, nullifiedAt: true },
      });
      if (
        !currentBooking ||
        currentBooking.bookingStatus.toLowerCase() !== priorStatus ||
        currentBooking.nullifiedAt?.getTime() !== booking.nullifiedAt?.getTime()
      ) {
        return { kind: 'booking_changed' as const };
      }

      const conflictsByLeg: Record<string, string[]> = {};
      const suggestionsByLeg: Record<string, string[]> = {};
      const sourceOccupancy = new Map<string, {
        occupied: Set<string>;
        activePassengerSeats: Set<string>;
        protectedSeats: Set<string>;
        source: typeof legSources[number]['source'];
      }>();

      for (const entry of legSources) {
        const { leg, sourceId, source, tripIds } = entry;
        let occupancy = sourceOccupancy.get(sourceId);
        if (!occupancy) {
          const occupiedValue: unknown = source.occupiedSeats ? JSON.parse(source.occupiedSeats) : [];
          const occupied = new Set(Array.isArray(occupiedValue) ? occupiedValue.map(String) : []);
          const temporaryLocks = source.tempLockedSeats
            ? source.tempLockedSeats.split(',').map((seat) => seat.trim()).filter(Boolean)
            : [];
          const activePassengers = await tx.passenger.findMany({
            where: {
              tripId: { in: tripIds },
              bookingId: { not: booking.id },
              booking: {
                nullifiedAt: null,
                bookingStatus: { notIn: ['cancelled', 'nullified'] },
                OR: [
                  { paymentStatus: { notIn: ['cancelled', 'failed', 'refunded'] } },
                  { reinstatedAt: { not: null } },
                ],
              },
            },
            select: { seatNumber: true },
          });
          const activePassengerSeats = new Set(activePassengers.map((passenger) => passenger.seatNumber));
          const reservations = await tx.seatReservation.findMany({
            where: { tripId: sourceId, expiresAt: { gt: new Date() } },
            select: { seatNumber: true },
          });
          const protectedSeats = new Set([
            ...temporaryLocks,
            ...activePassengerSeats,
            ...reservations.map((reservation) => reservation.seatNumber),
          ]);
          occupancy = { occupied, activePassengerSeats, protectedSeats, source };
          sourceOccupancy.set(sourceId, occupancy);
        }

        const unavailable = new Set([
          ...occupancy.occupied,
          ...occupancy.protectedSeats,
        ]);
        for (const oldSeat of leg.oldSeats) {
          if (!occupancy.protectedSeats.has(oldSeat)) unavailable.delete(oldSeat);
        }
        const conflicts = leg.requestedSeats.filter((seat) => unavailable.has(seat));
        const hasDuplicate = new Set(leg.requestedSeats).size !== leg.requestedSeats.length;
        if (conflicts.length || hasDuplicate) {
          const candidateSeats = generateSeatIds(
            occupancy.source.totalSeats,
            occupancy.source.replacementVehicles
          ).filter((seat) => !unavailable.has(seat));
          const alternative = Array.from(new Set(leg.requestedSeats.filter((seat) => !unavailable.has(seat))));
          for (const candidate of candidateSeats) {
            if (alternative.length >= leg.requestedSeats.length) break;
            if (!alternative.includes(candidate)) alternative.push(candidate);
          }
          conflictsByLeg[leg.name] = conflicts;
          suggestionsByLeg[leg.name] = alternative;
        }
      }

      if (Object.keys(conflictsByLeg).length > 0) {
        return {
          kind: 'seat_conflict' as const,
          conflicts: conflictsByLeg,
          suggestedSeats: suggestionsByLeg,
        };
      }

      const targetSeatByPassenger = new Map<string, string>();
      for (const leg of legs) {
        const roster = orderedPassengers(
          passengerRecords.filter((passenger) =>
            passenger.isReturn === (leg.name === 'return') && passenger.tripId === leg.tripId
          ),
          leg.oldSeats
        );
        roster.forEach((passenger, index) => {
          const targetSeat = leg.requestedSeats[index];
          if (targetSeat) {
            targetSeatByPassenger.set(
              `${passenger.tripId}|${passenger.isReturn}|${passenger.seatNumber}`,
              targetSeat
            );
          }
        });
      }
      const updatedPassengers = passengerRecords.map((passenger) => ({
        ...passenger,
        seatNumber: targetSeatByPassenger.get(
          `${passenger.tripId}|${passenger.isReturn}|${passenger.seatNumber}`
        ) || passenger.seatNumber,
      }));

      await tx.passenger.deleteMany({ where: { bookingId: booking.id } });
      await tx.passenger.createMany({
        data: updatedPassengers.map((passenger) => ({
          ...passenger,
          bookingId: booking.id,
        })),
      });

      for (const [sourceId, occupancy] of sourceOccupancy) {
        const currentOriginalSeats = legSources
          .filter((entry) => entry.sourceId === sourceId)
          .flatMap((entry) => entry.leg.oldSeats);
        const newSeats = legSources
          .filter((entry) => entry.sourceId === sourceId)
          .flatMap((entry) => entry.leg.requestedSeats);
        for (const oldSeat of currentOriginalSeats) {
          if (!occupancy.protectedSeats.has(oldSeat)) occupancy.occupied.delete(oldSeat);
        }
        for (const newSeat of newSeats) occupancy.occupied.add(newSeat);
        const temporaryLockCount = occupancy.source.tempLockedSeats
          ? occupancy.source.tempLockedSeats.split(',').filter(Boolean).length
          : 0;
        await tx.trip.update({
          where: { id: sourceId },
          data: {
            occupiedSeats: JSON.stringify(Array.from(occupancy.occupied)),
            availableSeats: Math.max(0, occupancy.source.totalSeats - occupancy.occupied.size - temporaryLockCount),
          },
        });
      }

      await tx.booking.update({
        where: { id: booking.id },
        data: {
          seats: JSON.stringify(requestedDepartureSeats),
          returnSeats: booking.returnTripId ? JSON.stringify(requestedReturnSeats) : null,
          bookingStatus: 'confirmed',
          reinstatedAt: new Date(),
          nullifiedAt: null,
          nullifiedPassengers: Prisma.DbNull,
        },
      });

      return {
        kind: 'reinstated' as const,
        paymentStatus: booking.paymentStatus,
        departureSeats: requestedDepartureSeats,
        returnSeats: requestedReturnSeats,
      };
    });

    if (result.kind === 'not_found') {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }
    if (result.kind === 'not_reinstatable') {
      return NextResponse.json({ error: 'Only cancelled or nullified bookings can be reinstated' }, { status: 409 });
    }
    if (result.kind === 'booking_changed') {
      return NextResponse.json({ error: 'Booking status changed; refresh and try again' }, { status: 409 });
    }
    if (result.kind === 'passenger_data_missing') {
      return NextResponse.json({ error: 'Passenger records are missing; this booking cannot be safely reinstated' }, { status: 409 });
    }
    if (result.kind === 'invalid_seats') {
      return NextResponse.json({ error: 'Seat selection must include exactly the booking’s original number of unique seats' }, { status: 400 });
    }
    if (result.kind === 'seat_conflict') {
      return NextResponse.json({
        error: 'One or more seats are no longer available',
        conflicts: result.conflicts,
        suggestedSeats: result.suggestedSeats,
      }, { status: 409 });
    }

    return NextResponse.json({
      success: true,
      message: 'Booking reinstated; payment status was left unchanged',
      paymentStatus: result.paymentStatus,
      seats: { departure: result.departureSeats, return: result.returnSeats },
    });
  } catch (error: unknown) {
    console.error('[REINSTATE] Failed to reinstate booking', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to reinstate booking' },
      { status: 500 }
    );
  }
}
