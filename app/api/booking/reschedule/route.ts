import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyAdminAuth } from "@/lib/adminAuth";
import { assertSeatsFree } from "@/lib/tripParent";

class RescheduleRequestError extends Error {}

function isSeatSelection(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.every((seat) => typeof seat === "string" && seat.trim().length > 0) &&
    new Set(value.map((seat) => (typeof seat === "string" ? seat.trim() : ""))).size === value.length;
}

function parseSeats(seatsStr: string | null): string[] {
  if (!seatsStr) return [];
  try {
    const parsed = JSON.parse(seatsStr);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // fall through to comma-separated
  }
  return seatsStr.split(",").map((s) => s.trim()).filter(Boolean);
}

export async function POST(req: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const {
      orderId,
      newTripId,
      newReturnTripId,
      newDepartureSeats,
      newReturnSeats,
      newTotalPrice,
      newRouteDestination,
    } = await req.json();

    if (typeof orderId !== "string" || !orderId.trim()) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }
    if (
      (newTripId !== undefined && (typeof newTripId !== "string" || !newTripId)) ||
      (newReturnTripId !== undefined && (typeof newReturnTripId !== "string" || !newReturnTripId)) ||
      (newRouteDestination !== undefined && typeof newRouteDestination !== "string")
    ) {
      return NextResponse.json({ error: "Trip and destination values must be valid strings" }, { status: 400 });
    }
    if (
      newTotalPrice !== undefined &&
      (typeof newTotalPrice !== "number" || !Number.isFinite(newTotalPrice) || newTotalPrice < 0)
    ) {
      return NextResponse.json({ error: "newTotalPrice must be a non-negative number" }, { status: 400 });
    }

    // Find booking with all related data
    const booking = await prisma.booking.findUnique({
      where: { orderId },
      include: { trip: true, returnTrip: true, passengers: true },
    });

    if (!booking) {
      return NextResponse.json({ error: "Booking not found" }, { status: 404 });
    }

    if (!booking.trip) {
      return NextResponse.json({ error: "Booking has no associated trip" }, { status: 400 });
    }
    if (booking.nullifiedAt || booking.bookingStatus.toLowerCase() === "nullified") {
      return NextResponse.json({ error: "Reinstate this booking before rescheduling it." }, { status: 409 });
    }

    const changingDeparture = typeof newTripId === "string" && newTripId !== booking.tripId;
    const changingReturn = typeof newReturnTripId === "string" && newReturnTripId !== booking.returnTripId;
    const changingDestination =
      typeof newRouteDestination === "string" &&
      newRouteDestination.trim().toLowerCase() !== booking.trip.routeDestination.trim().toLowerCase();
    const hasPriceOverride = newTotalPrice !== undefined;

    if (!changingDeparture && !changingReturn && !hasPriceOverride) {
      return NextResponse.json({ success: true, booking, message: "No changes requested" });
    }
    if (changingDestination && (!changingDeparture || (booking.returnTripId && !changingReturn))) {
      return NextResponse.json(
        { error: "Changing a destination requires a new departure trip and, for return bookings, a new return trip." },
        { status: 400 }
      );
    }
    if (changingReturn && !booking.returnTripId) {
      return NextResponse.json({ error: "A return trip cannot be added to a one-way booking here." }, { status: 400 });
    }

    const currentDepartureSeats = parseSeats(booking.seats);
    const currentReturnSeats = parseSeats(booking.returnSeats);
    const outboundPassengerCount = booking.passengers.filter((p) => !p.isReturn).length;
    const returnPassengerCount = booking.passengers.filter((p) => p.isReturn).length;

    // Validate seat counts match passenger counts
    if (newTripId && newTripId !== booking.tripId) {
      if (!isSeatSelection(newDepartureSeats) || newDepartureSeats.length === 0) {
        return NextResponse.json({ error: "Please select seats for the new departure trip" }, { status: 400 });
      }
      if (newDepartureSeats.length !== outboundPassengerCount) {
        return NextResponse.json({
          error: `You selected ${newDepartureSeats.length} seats but need ${outboundPassengerCount} for the departure trip`
        }, { status: 400 });
      }
    }

    if (newReturnTripId && newReturnTripId !== booking.returnTripId) {
      if (!isSeatSelection(newReturnSeats) || newReturnSeats.length === 0) {
        return NextResponse.json({ error: "Please select seats for the new return trip" }, { status: 400 });
      }
      if (newReturnSeats.length !== returnPassengerCount) {
        return NextResponse.json({
          error: `You selected ${newReturnSeats.length} seats but need ${returnPassengerCount} for the return trip`
        }, { status: 400 });
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      let finalTripId = booking.tripId;
      let finalReturnTripId = booking.returnTripId;

      // --- Handle departure trip reschedule ---
      if (newTripId && newTripId !== booking.tripId) {
        const newTrip = await tx.trip.findUnique({ where: { id: newTripId } });
        if (!newTrip) throw new Error("Selected departure trip not found");
        const expectedDestination = changingDestination
          ? newRouteDestination.trim()
          : booking.trip.routeDestination;
        if (
          newTrip.routeOrigin.trim().toLowerCase() !== booking.trip.routeOrigin.trim().toLowerCase() ||
          newTrip.routeDestination.trim().toLowerCase() !== expectedDestination.toLowerCase()
        ) {
          throw new RescheduleRequestError("The selected departure trip does not match the requested route.");
        }

        // Validate admin-selected seats against the shared bus inventory
        // (seat source = parent trip when the new trip is a segment child)
        await assertSeatsFree(tx, newTripId, newDepartureSeats, {
          excludeBookingId: booking.id,
          excludeReservedBy: booking.orderId,
        });
        const newSeatSourceId = newTrip.parentTripId || newTrip.id;

        // Add new seats to the seat source
        const newSeatSource = await tx.trip.findUnique({ where: { id: newSeatSourceId } });
        const occupied = parseSeats(newSeatSource?.occupiedSeats || "[]");
        const tempLocked = newSeatSource?.tempLockedSeats
          ? newSeatSource.tempLockedSeats.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const newOccupied = Array.from(new Set([...occupied, ...newDepartureSeats]));
        await tx.trip.update({
          where: { id: newSeatSourceId },
          data: {
            occupiedSeats: JSON.stringify(newOccupied),
            availableSeats: (newSeatSource?.totalSeats || newTrip.totalSeats) - newOccupied.length - tempLocked.length,
          },
        });

        // Remove old seats from old trip
        const oldTrip = await tx.trip.findUnique({ where: { id: booking.tripId } });
        if (oldTrip) {
          const oldSeatSourceId = oldTrip.parentTripId || oldTrip.id;
          const oldSeatSource = await tx.trip.findUnique({ where: { id: oldSeatSourceId } });
          const oldOccupied = parseSeats(oldSeatSource?.occupiedSeats || '[]');
          const updatedOldOccupied = oldOccupied.filter((seat) =>
            !currentDepartureSeats.includes(seat) ||
            (oldSeatSourceId === newSeatSourceId && newDepartureSeats.includes(seat))
          );
          await tx.trip.update({
            where: { id: oldSeatSourceId },
            data: {
              occupiedSeats: JSON.stringify(updatedOldOccupied),
              availableSeats:
                (oldSeatSource?.totalSeats || oldTrip.totalSeats) -
                updatedOldOccupied.length -
                (oldSeatSource?.tempLockedSeats ? oldSeatSource.tempLockedSeats.split(",").filter(Boolean).length : 0),
            },
          });
        }

        // Update passenger seat numbers to new selections
        const outboundPassengers = booking.passengers.filter((p) => !p.isReturn);
        for (let i = 0; i < outboundPassengers.length; i++) {
          await tx.passenger.update({
            where: { id: outboundPassengers[i].id },
            data: { seatNumber: newDepartureSeats[i], tripId: newTripId },
          });
        }
        // Update booking seats record
        await tx.booking.update({
          where: { id: booking.id },
          data: { seats: JSON.stringify(newDepartureSeats) },
        });

        finalTripId = newTripId;
      }

      // --- Handle return trip reschedule ---
      if (newReturnTripId && newReturnTripId !== booking.returnTripId) {
        const newReturnTrip = await tx.trip.findUnique({ where: { id: newReturnTripId } });
        if (!newReturnTrip) throw new Error("Selected return trip not found");
        const originalOrigin = booking.trip.routeOrigin;
        const expectedReturnOrigin = changingDestination
          ? newRouteDestination.trim()
          : booking.returnTrip?.routeOrigin;
        if (
          !expectedReturnOrigin ||
          newReturnTrip.routeOrigin.trim().toLowerCase() !== expectedReturnOrigin.trim().toLowerCase() ||
          newReturnTrip.routeDestination.trim().toLowerCase() !== originalOrigin.trim().toLowerCase()
        ) {
          throw new RescheduleRequestError(
            "The selected return trip must run from the new destination back to the original origin."
          );
        }

        // Validate against the shared bus inventory (seat source, not the child row)
        await assertSeatsFree(tx, newReturnTripId, newReturnSeats, {
          excludeBookingId: booking.id,
          excludeReservedBy: booking.orderId,
        });
        const newReturnSeatSourceId = newReturnTrip.parentTripId || newReturnTrip.id;

        const newReturnSeatSource = await tx.trip.findUnique({ where: { id: newReturnSeatSourceId } });
        const occupied = parseSeats(newReturnSeatSource?.occupiedSeats || "[]");
        const tempLocked = newReturnSeatSource?.tempLockedSeats
          ? newReturnSeatSource.tempLockedSeats.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const newOccupied = Array.from(new Set([...occupied, ...newReturnSeats]));
        await tx.trip.update({
          where: { id: newReturnSeatSourceId },
          data: {
            occupiedSeats: JSON.stringify(newOccupied),
            availableSeats: (newReturnSeatSource?.totalSeats || newReturnTrip.totalSeats) - newOccupied.length - tempLocked.length,
          },
        });

        // Remove old seats from old return trip
        if (booking.returnTripId) {
          const oldReturnTrip = await tx.trip.findUnique({ where: { id: booking.returnTripId } });
          if (oldReturnTrip) {
            const oldSeatSourceId = oldReturnTrip.parentTripId || oldReturnTrip.id;
            const oldSeatSource = await tx.trip.findUnique({ where: { id: oldSeatSourceId } });
            const oldOccupied = parseSeats(oldSeatSource?.occupiedSeats || '[]');
            const updatedOldOccupied = oldOccupied.filter((seat) =>
              !currentReturnSeats.includes(seat) ||
              (oldSeatSourceId === newReturnSeatSourceId && newReturnSeats.includes(seat))
            );
            await tx.trip.update({
              where: { id: oldSeatSourceId },
              data: {
                occupiedSeats: JSON.stringify(updatedOldOccupied),
                availableSeats:
                  (oldSeatSource?.totalSeats || oldReturnTrip.totalSeats) -
                  updatedOldOccupied.length -
                  (oldSeatSource?.tempLockedSeats ? oldSeatSource.tempLockedSeats.split(",").filter(Boolean).length : 0),
              },
            });
          }
        }

        // Update passenger seat numbers to new selections
        const returnPassengers = booking.passengers.filter((p) => p.isReturn);
        for (let i = 0; i < returnPassengers.length; i++) {
          await tx.passenger.update({
            where: { id: returnPassengers[i].id },
            data: { seatNumber: newReturnSeats[i], tripId: newReturnTripId },
          });
        }
        // Update booking return seats record
        await tx.booking.update({
          where: { id: booking.id },
          data: { returnSeats: JSON.stringify(newReturnSeats) },
        });

        finalReturnTripId = newReturnTripId;
      }

      // --- Update booking to point to new trips ---
      const bookingUpdateData: any = {
        tripId: finalTripId,
        returnTripId: finalReturnTripId,
      };
      if (newTotalPrice !== undefined) {
        bookingUpdateData.totalPrice = Number(newTotalPrice);
      }

      // Update boarding/dropping points when destination changes
      if (newTripId && newTripId !== booking.tripId) {
        const newTrip = await tx.trip.findUnique({ where: { id: finalTripId } });
        if (newTrip) {
          bookingUpdateData.boardingPoint = newTrip.routeOrigin;
          bookingUpdateData.droppingPoint = newTrip.routeDestination;
        }
      }
      if (newReturnTripId && newReturnTripId !== booking.returnTripId) {
        const newReturnTrip = await tx.trip.findUnique({ where: { id: newReturnTripId } });
        if (newReturnTrip) {
          bookingUpdateData.returnBoardingPoint = newReturnTrip.routeOrigin;
          bookingUpdateData.returnDroppingPoint = newReturnTrip.routeDestination;
        }
      }

      const updatedBooking = await tx.booking.update({
        where: { orderId },
        data: bookingUpdateData,
        include: { passengers: true, trip: true, returnTrip: true },
      });

      return updatedBooking;
    });

    return NextResponse.json({ success: true, booking: result });
  } catch (err: any) {
    console.error("[Reschedule] Error:", err);
    if (err instanceof RescheduleRequestError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
