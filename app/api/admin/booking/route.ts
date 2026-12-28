// app/admin/booking/route.ts
import { PrismaClient } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAuth } from '@/lib/adminAuth';
import jwt from 'jsonwebtoken';
import { normalizeAddons } from '@/lib/addons';

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET || 'changeme-in-production';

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function verifyConsultantAuth(req: NextRequest) {
  const token = req.cookies.get('consultant_token')?.value;
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET) as { id?: string };
    if (!payload?.id) return null;
    const consultant = await prisma.consultant.findUnique({
      where: { id: payload.id },
      select: { id: true, name: true, email: true },
    });
    return consultant;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  // Verify admin or consultant authentication
  const auth = await verifyAdminAuth();
  const consultant = !auth.authorized ? await verifyConsultantAuth(req) : null;
  if (!auth.authorized && !consultant) {
    return NextResponse.json(
      { error: 'Unauthorized. Admin or consultant authentication required.' },
      { status: 401 }
    );
  }

  try {
    const bookings = await prisma.booking.findMany({
      include: {
        trip: true, // Include trip details
        returnTrip: true, // Include return trip details if applicable
        passengers: true, // Include actual passenger records
      },
      orderBy: {
        createdAt: 'desc', // Order by creation date, newest first
      },
    });

    // Transform the bookings data to match the expected frontend structure
    const formattedBookings = bookings.map((booking) => {
      const archivedPassengers: Record<string, unknown>[] = [];
      if (Array.isArray(booking.nullifiedPassengers)) {
        for (const passenger of booking.nullifiedPassengers) {
          if (isRecord(passenger)) archivedPassengers.push(passenger);
        }
      }
      const passengerList = booking.passengers.length > 0
        ? booking.passengers.map((p) => ({
            name: `${p.title || ''} ${p.firstName || ''} ${p.lastName || ''}`.trim(),
            seat: p.seatNumber || '',
            type: p.type || 'adult',
            passportNumber: p.passportNumber || '',
            hasInfant: p.hasInfant,
            infantName: p.infantName || '',
            infantBirthdate: p.infantBirthdate || '',
            infantPassportNumber: p.infantPassportNumber || '',
            isReturn: p.isReturn,
        }))
        : archivedPassengers.map((p) => ({
            name: `${typeof p.title === 'string' ? p.title : ''} ${typeof p.firstName === 'string' ? p.firstName : ''} ${typeof p.lastName === 'string' ? p.lastName : ''}`.trim(),
            seat: typeof p.seatNumber === 'string' ? p.seatNumber : '',
            type: typeof p.type === 'string' ? p.type : 'adult',
            passportNumber: typeof p.passportNumber === 'string' ? p.passportNumber : '',
            hasInfant: p.hasInfant === true,
            infantName: typeof p.infantName === 'string' ? p.infantName : '',
            infantBirthdate: typeof p.infantBirthdate === 'string' ? p.infantBirthdate : '',
            infantPassportNumber: typeof p.infantPassportNumber === 'string' ? p.infantPassportNumber : '',
            isReturn: p.isReturn === true,
          }));

      // Count passengers by leg
      const outboundPassengers = passengerList.filter(p => !p.isReturn);
      const returnPassengers = passengerList.filter(p => p.isReturn);
      const actualPassengers = outboundPassengers.length;

      // Build a display name: first passenger name, or purchaser name if no passengers
      const firstPassenger = passengerList.find((p) => p.name && !p.isReturn);
      const passengerDisplayName = firstPassenger
        ? actualPassengers > 1
          ? `${firstPassenger.name} +${actualPassengers - 1}`
          : firstPassenger.name
        : booking.userName;

      // Build return trip passenger list
      const returnPassengerList = returnPassengers;

      return {
        id: booking.id,
        bookingRef: booking.orderId,
        createdAt: booking.createdAt,
        passengerName: passengerDisplayName,
        purchaserName: booking.userName,
        email: booking.userEmail,
        phone: booking.userPhone || '',
        passengers: outboundPassengers.length,
        returnPassengers: returnPassengers.length,
        totalPassengers: outboundPassengers.length + returnPassengers.length,
        passengerList,
        tripId: booking.tripId,
        returnTripId: booking.returnTripId,
        route: `${booking.trip?.routeOrigin} to ${booking.trip?.routeDestination}`,
        date: booking.trip?.departureDate || new Date(),
        time: booking.trip?.departureTime || '',
        bus: booking.trip?.routeName || '',
        boardingPoint: booking.boardingPoint,
        droppingPoint: booking.droppingPoint,
        seats: parseSeats(booking.seats),
        totalAmount: booking.totalPrice,
        paymentMethod: booking.paymentMode,
        paymentStatus: booking.paymentStatus,
        bookingStatus: booking.nullifiedAt ? 'nullified' : booking.bookingStatus,
        nullifiedAt: booking.nullifiedAt,
        routeOrigin: booking.trip?.routeOrigin || '',
        routeDestination: booking.trip?.routeDestination || '',
        specialRequests: '',
        addons: normalizeAddons(booking.addons),
        returnTrip: booking.returnTrip ? {
          route: `${booking.returnTrip.routeOrigin} to ${booking.returnTrip.routeDestination}`,
          routeOrigin: booking.returnTrip.routeOrigin,
          routeDestination: booking.returnTrip.routeDestination,
          date: booking.returnTrip.departureDate || new Date(),
          time: booking.returnTrip.departureTime || '',
          bus: booking.returnTrip.routeName || '',
          boardingPoint: booking.returnBoardingPoint || '',
          droppingPoint: booking.returnDroppingPoint || '',
          seats: parseSeats(booking.returnSeats),
          passengers: returnPassengerList,
        } : undefined,
      };
    });

    return NextResponse.json(formattedBookings);
  } catch (error) {
    console.error('Error fetching bookings:', error);
    return NextResponse.json(
      {
        message: 'Failed to fetch bookings',
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
