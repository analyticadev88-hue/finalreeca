import { prisma } from '@/lib/prisma';

// Frees a booking's seats from the seat-source trip's occupiedSeats and
// recalculates availableSeats — the same logic the admin nullify action uses,
// extracted so payment-failure paths can release seats without deleting the
// booking record.

const parseSeatsArray = (seatsString: string | null | undefined): string[] => {
  if (!seatsString) return [];
  try {
    const parsed = JSON.parse(seatsString);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const freeSeatsOnTrip = async (tripId: string, seatsToRemove: string[]) => {
  if (!tripId || seatsToRemove.length === 0) return;

  const trip = await prisma.trip.findUnique({ where: { id: tripId } });
  if (!trip) return;

  // Resolve seat source (parent trip if linked)
  const seatSourceId = trip.parentTripId || tripId;
  const seatSource = seatSourceId !== tripId
    ? await prisma.trip.findUnique({ where: { id: seatSourceId } })
    : trip;
  if (!seatSource) return;

  const currentOccupied = parseSeatsArray(seatSource.occupiedSeats);
  const newOccupied = currentOccupied.filter(seat => !seatsToRemove.includes(seat));
  if (newOccupied.length === currentOccupied.length) return; // nothing to free

  const tempLockedCount = seatSource.tempLockedSeats
    ? seatSource.tempLockedSeats.split(',').filter(Boolean).length
    : 0;

  await prisma.trip.update({
    where: { id: seatSourceId },
    data: {
      occupiedSeats: JSON.stringify(newOccupied),
      availableSeats: seatSource.totalSeats - newOccupied.length - tempLockedCount,
    },
  });
};

export async function releaseBookingSeats(booking: {
  tripId: string;
  returnTripId?: string | null;
  seats: string;
  returnSeats?: string | null;
}) {
  const departureSeats = parseSeatsArray(booking.seats);
  if (departureSeats.length > 0) {
    await freeSeatsOnTrip(booking.tripId, departureSeats);
  }
  const returnSeats = parseSeatsArray(booking.returnSeats);
  if (booking.returnTripId && returnSeats.length > 0) {
    await freeSeatsOnTrip(booking.returnTripId, returnSeats);
  }
}
