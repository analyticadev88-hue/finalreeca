// app/api/booking/[orderId]/route.ts
import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { verifyAdminAuth } from '@/lib/adminAuth';
import { assertSeatsFree, lockSeatSource } from '@/lib/tripParent';
import { resolveDisplayServiceType } from '@/lib/busRoutes';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Fix API route signature for Next.js App Router (await params)
export async function GET(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await context.params;

  if (!orderId) {
    return NextResponse.json(
      { success: false, error: "Missing order ID" },
      { status: 400 }
    );
  }

  try {
    const booking = await prisma.booking.findUnique({
      where: { orderId },
      include: {
        passengers: true,
        trip: true,
        returnTrip: true,
        agent: { select: { name: true, organization: true } },
        consultant: { select: { name: true, organization: true } },
      },
    });

    if (!booking) {
      return NextResponse.json(
        { success: false, error: "Booking not found" },
        { status: 404 }
      );
    }

    // Map all passenger fields for the ticket
    const passengers = (booking.passengers || []).map((p: any) => ({
      id: p.id,
      name: `${p.firstName} ${p.lastName}`,
      firstName: p.firstName,
      lastName: p.lastName,
      seat: p.seatNumber,
      title: p.title,
      type: p.type,
      isReturn: p.isReturn,
      hasInfant: !!p.hasInfant,
      infantName: p.infantName || "",
      infantBirthdate: p.infantBirthdate || "",
      infantPassportNumber: p.infantPassportNumber || "",
      birthdate: p.birthdate || "",
      passportNumber: p.passportNumber || "",
      phone: p.phone,
      nextOfKinName: p.nextOfKinName,
      nextOfKinPhone: p.nextOfKinPhone,
    }));

    // Parse seats
    const parseSeats = (seats: any): string[] => {
      if (!seats) return [];
      if (Array.isArray(seats)) return seats;
      if (typeof seats === "string") {
        try {
          return JSON.parse(seats);
        } catch {
          return seats.split(",").map((s: string) => s.trim());
        }
      }
      return [];
    };

    const departureSeats = parseSeats(booking.seats);
    const returnSeats = parseSeats(booking.returnSeats);

    // Build trips
    const departureTrip = {
      route: booking.trip?.routeName || "Unknown Route",
      date: booking.trip?.departureDate || new Date().toISOString(),
      time: booking.trip?.departureTime || "00:00",
      bus: booking.trip
        ? resolveDisplayServiceType({
            departureTime: booking.trip.departureTime,
            serviceType: booking.trip.serviceType,
            routeOrigin: booking.trip.routeOrigin,
            routeDestination: booking.trip.routeDestination,
          })
        : "Standard Bus",
      boardingPoint: booking.boardingPoint,
      droppingPoint: booking.droppingPoint,
      seats: departureSeats,
      passengers: passengers.filter((p: any) => !p.isReturn)
    };

    const returnTrip = booking.returnTripId ? {
      route: booking.returnTrip?.routeName || "Unknown Route",
      date: booking.returnTrip?.departureDate || new Date().toISOString(),
      time: booking.returnTrip?.departureTime || "00:00",
      bus: booking.returnTrip
        ? resolveDisplayServiceType({
            departureTime: booking.returnTrip.departureTime,
            serviceType: booking.returnTrip.serviceType,
            routeOrigin: booking.returnTrip.routeOrigin,
            routeDestination: booking.returnTrip.routeDestination,
          })
        : "Standard Bus",
      boardingPoint: booking.returnBoardingPoint,
      droppingPoint: booking.returnDroppingPoint,
      seats: returnSeats,
      passengers: passengers.filter((p: any) => p.isReturn)
    } : undefined;

    // Format add-ons as array for ticket
    const ADDON_MAP: Record<string, string> = {
      extraBaggage: "Extra Baggage (P300)",
      wimpyMeal1: "Wimpy Meal for 1 (P67)",
      wimpyMeal2: "Wimpy Meal for 2 (P137)",
      travelInsurance: "Travel Insurance (P450)",
    };

    const addonsArr: any[] = [];
    if (booking.addons && typeof booking.addons === 'object' && !Array.isArray(booking.addons)) {
      Object.entries(booking.addons).forEach(([key, selection]: [string, any]) => {
        if (selection.departure || selection.return) {
          const name = ADDON_MAP[key] || key;
          const detailsParts = [];
          if (selection.departure) {
            detailsParts.push(`Departure${selection.departurePref ? ` (${selection.departurePref})` : ""}`);
          }
          if (selection.return) {
            detailsParts.push(`Return${selection.returnPref ? ` (${selection.returnPref})` : ""}`);
          }
          const details = detailsParts.join(" & ");
          
          const priceMap: Record<string, string> = {
            extraBaggage: "P300",
            wimpyMeal1: "P67",
            wimpyMeal2: "P137",
            travelInsurance: "P450",
          };
          
          addonsArr.push({
            name,
            details: `Trip: ${details}`,
            price: priceMap[key] || "" 
          });
        }
      });
    } else if (Array.isArray(booking.addons)) {
      addonsArr.push(...booking.addons);
    }

    // Build response
    const responseData = {
      bookingRef: booking.orderId,
      createdAt: booking.createdAt,
      userName: booking.userName,
      userEmail: booking.userEmail,
      userPhone: booking.userPhone,
      totalAmount: booking.totalPrice,
      paymentMethod: booking.paymentMode || "Credit Card",
      paymentStatus: booking.paymentStatus,
      bookingStatus: booking.nullifiedAt ? 'nullified' : booking.bookingStatus,
      contactDetails: {
        name: booking.userName,
        email: booking.userEmail,
        mobile: booking.userPhone,
        idType: "Passport",
        idNumber: booking.contactIdNumber || "-",
      },
      emergencyContact: {
        name: booking.emergencyContactName || "-",
        phone: booking.emergencyContactPhone || "-",
      },
      addons: addonsArr,
      passengers,
      departureTrip,
      returnTrip,
      agent: booking.agent,
      consultant: booking.consultant,
    };

    console.log("Final response data:", JSON.stringify(responseData, null, 2));
    return NextResponse.json(responseData);
  } catch (error: any) {
    console.error("Booking fetch error:", error);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ orderId: string }> }) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  const { orderId } = await context.params;
  if (!orderId) {
    return NextResponse.json({ success: false, error: "Missing order ID" }, { status: 400 });
  }

  try {
    const data = await request.json();
    const result = await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { orderId },
        include: { passengers: true },
      });
      if (!booking) return { kind: 'not_found' as const };
      if (booking.nullifiedAt || booking.bookingStatus.toLowerCase() === 'nullified') {
        return { kind: 'nullified' as const };
      }

      const submittedPassengers: unknown[] | undefined = Array.isArray(data.passengers)
        ? data.passengers
        : undefined;
      const passengerUpdates: Array<{
        id: string;
        tripId: string;
        isReturn: boolean;
        oldSeat: string;
        seat: string;
        firstName: string;
        lastName: string;
        title: string;
        passportNumber: string | null;
        type: string | null;
        phone: string | null;
        nextOfKinName: string | null;
        nextOfKinPhone: string | null;
        hasInfant: boolean;
        infantName: string | null;
        infantBirthdate: string | null;
        infantPassportNumber: string | null;
      }> = [];

      if (submittedPassengers) {
        if (submittedPassengers.length !== booking.passengers.length) {
          return { kind: 'passenger_mismatch' as const };
        }
        const submittedById = new Map<string, Record<string, unknown>>();
        for (const value of submittedPassengers) {
          if (
            !isRecord(value) ||
            typeof value.id !== 'string' ||
            submittedById.has(value.id)
          ) {
            return { kind: 'passenger_mismatch' as const };
          }
          submittedById.set(value.id, value);
        }
        if (booking.passengers.some((passenger) => !submittedById.has(passenger.id))) {
          return { kind: 'passenger_mismatch' as const };
        }

        for (const passenger of booking.passengers) {
          const submitted = submittedById.get(passenger.id)!;
          const seat = typeof submitted.seat === 'string'
            ? submitted.seat.trim()
            : typeof submitted.seatNumber === 'string'
              ? submitted.seatNumber.trim()
              : passenger.seatNumber;
          const firstName = typeof submitted.firstName === 'string' ? submitted.firstName.trim() : passenger.firstName;
          const lastName = typeof submitted.lastName === 'string' ? submitted.lastName.trim() : passenger.lastName;
          const title = typeof submitted.title === 'string' ? submitted.title.trim() : passenger.title;
          if (!seat || !firstName || !lastName || !title) {
            return { kind: 'invalid_passenger' as const };
          }
          passengerUpdates.push({
            id: passenger.id,
            tripId: passenger.tripId,
            isReturn: passenger.isReturn,
            oldSeat: passenger.seatNumber,
            seat,
            firstName,
            lastName,
            title,
            passportNumber: typeof submitted.passportNumber === 'string' ? submitted.passportNumber : null,
            type: typeof submitted.type === 'string' ? submitted.type : passenger.type,
            phone: typeof submitted.phone === 'string' ? submitted.phone : null,
            nextOfKinName: typeof submitted.nextOfKinName === 'string' ? submitted.nextOfKinName : null,
            nextOfKinPhone: typeof submitted.nextOfKinPhone === 'string' ? submitted.nextOfKinPhone : null,
            hasInfant: submitted.hasInfant === true,
            infantName: typeof submitted.infantName === 'string' ? submitted.infantName : null,
            infantBirthdate: typeof submitted.infantBirthdate === 'string' ? submitted.infantBirthdate : null,
            infantPassportNumber: typeof submitted.infantPassportNumber === 'string' ? submitted.infantPassportNumber : null,
          });
        }

        const seatGroups = new Map<string, string[]>();
        for (const passenger of passengerUpdates) {
          const group = seatGroups.get(passenger.tripId) || [];
          group.push(passenger.seat);
          seatGroups.set(passenger.tripId, group);
        }
        if (Array.from(seatGroups.values()).some((seats) => new Set(seats).size !== seats.length)) {
          return { kind: 'duplicate_seats' as const };
        }

        const tripSources = await Promise.all(
          Array.from(seatGroups.keys()).map(async (tripId) => {
            const trip = await tx.trip.findUnique({
              where: { id: tripId },
              select: { id: true, parentTripId: true },
            });
            if (!trip) throw new Error(`Trip ${tripId} not found`);
            return { tripId, sourceId: trip.parentTripId || trip.id };
          })
        );
        const sourceIds = Array.from(new Set(tripSources.map((trip) => trip.sourceId))).sort();
        for (const sourceId of sourceIds) await lockSeatSource(tx, sourceId);
        const latestBooking = await tx.booking.findUnique({
          where: { id: booking.id },
          include: { passengers: true },
        });
        if (!latestBooking || latestBooking.nullifiedAt) {
          return { kind: 'nullified' as const };
        }
        if (
          latestBooking.updatedAt.getTime() !== booking.updatedAt.getTime() ||
          latestBooking.passengers.length !== booking.passengers.length
        ) {
          return { kind: 'booking_changed' as const };
        }

        for (const [tripId, seats] of seatGroups) {
          await assertSeatsFree(tx, tripId, seats, {
            excludeReservedBy: booking.orderId,
            excludeBookingId: booking.id,
          });
        }

        for (const passenger of passengerUpdates) {
          if (passenger.seat !== passenger.oldSeat) {
            await tx.passenger.update({
              where: { id: passenger.id },
              data: { seatNumber: `__amend_${booking.id}_${passenger.id}` },
            });
          }
        }
        for (const passenger of passengerUpdates) {
          await tx.passenger.update({
            where: { id: passenger.id },
            data: {
              firstName: passenger.firstName,
              lastName: passenger.lastName,
              title: passenger.title,
              passportNumber: passenger.passportNumber,
              type: passenger.type,
              phone: passenger.phone,
              seatNumber: passenger.seat,
              nextOfKinName: passenger.nextOfKinName,
              nextOfKinPhone: passenger.nextOfKinPhone,
              hasInfant: passenger.hasInfant,
              infantName: passenger.infantName,
              infantBirthdate: passenger.infantBirthdate,
              infantPassportNumber: passenger.infantPassportNumber,
            },
          });
        }

        const departureSeats = passengerUpdates.filter((passenger) => !passenger.isReturn).map((passenger) => passenger.seat);
        const returnSeats = passengerUpdates.filter((passenger) => passenger.isReturn).map((passenger) => passenger.seat);
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            seats: JSON.stringify(departureSeats),
            returnSeats: booking.returnTripId ? JSON.stringify(returnSeats) : null,
          },
        });
      }

      const contactDetails = typeof data.contactDetails === 'object' && data.contactDetails !== null
        ? data.contactDetails
        : {};
      const emergencyContact = typeof data.emergencyContact === 'object' && data.emergencyContact !== null
        ? data.emergencyContact
        : {};
      const paymentStatus = typeof data.paymentStatus === 'string' ? data.paymentStatus : undefined;
      const paymentMethod = typeof data.paymentMethod === 'string' ? data.paymentMethod : undefined;
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          userName: typeof contactDetails.name === 'string' ? contactDetails.name : undefined,
          userEmail: typeof contactDetails.email === 'string' ? contactDetails.email : undefined,
          userPhone: typeof contactDetails.mobile === 'string' ? contactDetails.mobile : undefined,
          contactIdNumber: typeof contactDetails.idNumber === 'string' ? contactDetails.idNumber : undefined,
          emergencyContactName: typeof emergencyContact.name === 'string' ? emergencyContact.name : undefined,
          emergencyContactPhone: typeof emergencyContact.phone === 'string' ? emergencyContact.phone : undefined,
          paymentStatus,
          paymentMode: paymentMethod,
          ...(paymentStatus?.toLowerCase() === 'paid' ? { bookingStatus: 'confirmed' } : {}),
          ...(paymentStatus?.toLowerCase() === 'cancelled' ? { bookingStatus: 'cancelled' } : {}),
        },
      });
      if (submittedPassengers) {
        for (const tripId of new Set(booking.passengers.map((passenger) => passenger.tripId))) {
          await syncTripOccupancy(tx, tripId);
        }
      }

      return { kind: 'updated' as const };
    });

    if (result.kind === 'not_found') {
      return NextResponse.json({ success: false, error: 'Booking not found' }, { status: 404 });
    }
    if (result.kind === 'nullified') {
      return NextResponse.json({ success: false, error: 'Reinstate this booking before editing it.' }, { status: 409 });
    }
    if (result.kind === 'booking_changed') {
      return NextResponse.json(
        { success: false, error: 'Booking changed while you were editing. Reload it and try again.' },
        { status: 409 }
      );
    }
    if (result.kind === 'passenger_mismatch') {
      return NextResponse.json({ success: false, error: 'Passenger list changed. Reload the booking and try again.' }, { status: 409 });
    }
    if (result.kind === 'invalid_passenger') {
      return NextResponse.json({ success: false, error: 'Each passenger must have a name and seat.' }, { status: 400 });
    }
    if (result.kind === 'duplicate_seats') {
      return NextResponse.json({ success: false, error: 'Two passengers cannot be assigned the same seat on one trip.' }, { status: 400 });
    }
    return NextResponse.json({ success: true, message: 'Booking updated successfully' });
  } catch (error: unknown) {
    console.error("Booking update error:", error);
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'SEATS_UNAVAILABLE') {
      const seats = 'seats' in error && Array.isArray(error.seats) ? error.seats.join(', ') : '';
      return NextResponse.json(
        { success: false, error: seats ? `Seat(s) ${seats} are no longer available.` : 'One or more seats are no longer available.' },
        { status: 409 }
      );
    }
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
      return NextResponse.json(
        { success: false, error: 'A selected seat was just booked by someone else. Refresh availability and choose another seat.' },
        { status: 409 }
      );
    }
    return NextResponse.json({ success: false, error: error instanceof Error ? error.message : 'Booking update failed' }, { status: 500 });
  }
}

/**
 * Utility to synchronize Trip.occupiedSeats and Trip.availableSeats
 * For child trips, syncs the parent trip's occupancy.
 */
async function syncTripOccupancy(tx: Prisma.TransactionClient, tripId: string) {
  const trip = await tx.trip.findUnique({
    where: { id: tripId },
    select: { parentTripId: true, totalSeats: true, tempLockedSeats: true }
  });

  if (!trip) return;

  const seatSourceId = trip.parentTripId || tripId;
  const seatSource = await tx.trip.findUnique({
    where: { id: seatSourceId },
    select: { id: true, totalSeats: true, tempLockedSeats: true }
  });

  if (!seatSource) return;

  // Get all confirmed seats from passengers on the seat source trip AND any child trips
  const childTripIds = await tx.trip.findMany({
    where: { parentTripId: seatSourceId },
    select: { id: true }
  });
  const relevantTripIds = [seatSourceId, ...childTripIds.map(c => c.id)];

  const allPassengers = await tx.passenger.findMany({
    where: {
      tripId: { in: relevantTripIds },
      // Same status semantics as lib/tripParent.findSeatConflicts — a seat is
      // sold unless the booking or its payment was cancelled. Filtering on
      // 'confirmed' alone used to drop pending/completed passengers here and
      // silently free their seats back into the pool.
      booking: {
        nullifiedAt: null,
        bookingStatus: { notIn: ['cancelled', 'Cancelled', 'nullified', 'Nullified'] },
        OR: [
          { paymentStatus: { notIn: ['cancelled', 'Cancelled', 'failed', 'Failed', 'refunded', 'Refunded'] } },
          { reinstatedAt: { not: null } },
        ],
      },
    },
    select: { seatNumber: true }
  });

  const occupiedSeats = Array.from(new Set(allPassengers.map(p => p.seatNumber)));
  const tempLockedCount = seatSource.tempLockedSeats ? seatSource.tempLockedSeats.split(',').filter(Boolean).length : 0;
  const availableSeats = Math.max(0, seatSource.totalSeats - occupiedSeats.length - tempLockedCount);

  await tx.trip.update({
    where: { id: seatSourceId },
    data: {
      occupiedSeats: JSON.stringify(occupiedSeats),
      availableSeats
    }
  });
}
