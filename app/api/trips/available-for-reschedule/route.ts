import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getBusAvailabilityForTrips } from "@/lib/busAvailability";
import { verifyAdminAuth } from "@/lib/adminAuth";

// Convert old seat format (e.g., "3C") to new numeric format (1-57)
const convertOldSeatToNew = (oldSeatId: string): string | null => {
  const match = oldSeatId.match(/^(\d+)([A-D])$/);
  if (!match) return null;
  const row = parseInt(match[1]);
  const letter = match[2];
  let newId: number;
  switch (letter) {
    case 'A': newId = 4 * row - 1; break;
    case 'B': newId = 4 * row; break;
    case 'C': newId = 4 * row - 2; break;
    case 'D': newId = 4 * row - 3; break;
    default: return null;
  }
  return String(newId);
};

const convertOldSeatsToNew = (oldSeats: string[]): string[] => {
  return oldSeats.map(seat => {
    const converted = convertOldSeatToNew(seat);
    return converted !== null ? converted : seat;
  });
};

export async function GET(req: NextRequest) {
  const auth = await verifyAdminAuth();
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(req.url);
    const routeOrigin = searchParams.get("routeOrigin");
    const routeDestination = searchParams.get("routeDestination");
    const date = searchParams.get("date");
    const currentSeats = searchParams.get("currentSeats"); // comma-separated seat numbers
    const excludeTripId = searchParams.get("excludeTripId"); // current trip to exclude
    const excludeBookingId = searchParams.get("excludeBookingId") || undefined;
    const excludeReservedBy = searchParams.get("excludeReservedBy") || undefined;

    if (!routeOrigin || !routeDestination || !date) {
      return NextResponse.json(
        { error: "routeOrigin, routeDestination, and date are required" },
        { status: 400 }
      );
    }

    const selectedDate = new Date(`${date}T00:00:00.000Z`);
    if (Number.isNaN(selectedDate.getTime())) {
      return NextResponse.json({ error: "date must be a valid YYYY-MM-DD date" }, { status: 400 });
    }
    const startDate = new Date(selectedDate.getTime() - 12 * 60 * 60 * 1000);
    const endDate = new Date(selectedDate.getTime() + 36 * 60 * 60 * 1000);

    const trips = await prisma.trip.findMany({
      where: {
        routeOrigin: { equals: routeOrigin, mode: "insensitive" },
        routeDestination: { equals: routeDestination, mode: "insensitive" },
        departureDate: { gte: startDate, lte: endDate },
        hasDeparted: false,
        isChartered: false,
        ...(excludeTripId ? { id: { not: excludeTripId } } : {}),
      },
      orderBy: { departureTime: "asc" },
    });
    const availabilityByTrip = await getBusAvailabilityForTrips(trips, {
      excludeBookingId,
      excludeReservedBy,
    });

    const requestedSeats = currentSeats
      ? convertOldSeatsToNew(currentSeats.split(",").map((s) => s.trim()).filter(Boolean))
      : [];

    const tripsWithAvailability = trips.map((trip) => {
      const availability = availabilityByTrip.get(trip.id);
      const blocked = convertOldSeatsToNew(availability?.unavailableSeats || []);
      const availableCount = availability?.availableSeats || 0;

      // Check if all currently selected seats are available on this trip
      const seatConflicts = requestedSeats.filter((seat) => blocked.includes(seat));
      const allSeatsAvailable = requestedSeats.length > 0 && seatConflicts.length === 0;

      return {
        id: trip.id,
        routeName: trip.routeName,
        routeOrigin: trip.routeOrigin,
        routeDestination: trip.routeDestination,
        departureDate: trip.departureDate.toISOString(),
        departureTime: trip.departureTime,
        serviceType: trip.serviceType,
        totalSeats: availability?.totalSeats || trip.totalSeats,
        availableSeats: availableCount,
        occupiedSeats: blocked,
        tempLockedSeats: [],
        fare: trip.fare,
        boardingPoint: trip.boardingPoint,
        droppingPoint: trip.droppingPoint,
        allSeatsAvailable,
        seatConflicts,
        currentSeats: requestedSeats,
      };
    });

    return NextResponse.json({ trips: tripsWithAvailability });
  } catch (err: any) {
    console.error("[AvailableForReschedule] Error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
