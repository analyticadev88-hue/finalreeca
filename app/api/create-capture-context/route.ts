import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import cybersourceRestApi, { type CybersourceConfig } from 'cybersource-rest-client';
import { createBookingWithRetry } from '@/lib/retrybookingservice';
import * as reservationService from '@/lib/reservationService';
import { cookies } from 'next/headers';
import jwt from 'jsonwebtoken';
import { resolveSeatSourceTripId } from '@/lib/tripParent';
import { bookingProtection, handleArcjetDecision, logArcjetDecision } from '@/lib/arcjet';

const JWT_SECRET = process.env.JWT_SECRET || 'topo123';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizeSeats = (seats: unknown[]): string[] | null => {
  const normalized: string[] = [];
  for (const seat of seats) {
    if (typeof seat === 'string' && seat.trim()) {
      normalized.push(seat.trim());
    } else if (isRecord(seat) && typeof seat.seatNumber === 'string' && seat.seatNumber.trim()) {
      normalized.push(seat.seatNumber.trim());
    } else {
      return null;
    }
  }
  return normalized;
};

export async function POST(request: NextRequest) {
  try {
    const bodyValue: unknown = await request.json();
    if (!isRecord(bodyValue)) {
      return NextResponse.json({ error: 'Invalid booking request' }, { status: 400 });
    }
    const body = bodyValue;
    const { totalPrice, userName, userEmail, selectedSeats, tripId, userPhone, userAddress } = body;

    if (
      typeof tripId !== 'string' ||
      typeof userName !== 'string' ||
      !userName.trim() ||
      typeof userEmail !== 'string' ||
      !userEmail.trim() ||
      !Array.isArray(selectedSeats) ||
      selectedSeats.length === 0 ||
      (body.returnTripId !== undefined && typeof body.returnTripId !== 'string') ||
      !Number.isFinite(Number(totalPrice)) ||
      Number(totalPrice) <= 0
    ) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    const decision = await bookingProtection.protect(request, {
      email: userEmail,
      requested: 1,
    });
    logArcjetDecision(decision, '/api/create-capture-context');
    const arcjetResult = handleArcjetDecision(decision);
    if (arcjetResult.denied) {
      return NextResponse.json({ error: arcjetResult.message }, { status: arcjetResult.status });
    }

    const orderId = typeof body.orderId === 'string' && body.orderId.trim()
      ? body.orderId.trim()
      : randomUUID();
    if (body.reservationToken) {
      return NextResponse.json({ error: 'Reservation payment links must use their assigned payment method.' }, { status: 400 });
    }
    const bookingData: Record<string, unknown> = {
      ...body,
      orderId,
      totalPrice: Number(totalPrice),
      paymentMode: 'Cybersource',
      paymentStatus: 'pending',
    };
    const merchantId = process.env.CYBERSOURCE_MERCHANT_ID;
    const keyId = process.env.CYBERSOURCE_KEY_ID;
    const secretKey = process.env.CYBERSOURCE_SECRET_KEY;
    const runEnvironment = process.env.CYBERSOURCE_RUN_ENVIRONMENT ||
      (process.env.NODE_ENV === 'production' ? '' : 'apitest.cybersource.com');
    if (!merchantId || !keyId || !secretKey || !runEnvironment) {
      console.error('[CAPTURE-CONTEXT] CyberSource environment configuration is incomplete');
      return NextResponse.json({ error: 'Payment gateway is not configured. Please try again later.' }, { status: 500 });
    }

    const configuredUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://reecabus.co.bw';
    const configuredAppUrl = new URL(configuredUrl);
    const configuredOrigin = configuredAppUrl.origin;
    const allowedOrigins = new Set<string>([configuredOrigin]);
    if (configuredAppUrl.hostname === 'reecabus.co.bw') {
      allowedOrigins.add('https://www.reecabus.co.bw');
    } else if (configuredAppUrl.hostname === 'www.reecabus.co.bw') {
      allowedOrigins.add('https://reecabus.co.bw');
    }
    for (const origin of (process.env.CYBERSOURCE_ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean)) {
      const parsedOrigin = new URL(origin);
      const isLocalTestOrigin =
        runEnvironment.includes('apitest') &&
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      if (parsedOrigin.protocol !== 'https:' && !isLocalTestOrigin) {
        return NextResponse.json({ error: 'CyberSource allowed origins must use HTTPS' }, { status: 500 });
      }
      allowedOrigins.add(parsedOrigin.origin);
    }
    const requestOrigin = request.headers.get('origin');
    if (requestOrigin) {
      let normalizedRequestOrigin: string;
      try {
        normalizedRequestOrigin = new URL(requestOrigin).origin;
      } catch {
        return NextResponse.json({ error: 'Invalid request origin' }, { status: 400 });
      }
      const isLocalTestOrigin =
        runEnvironment.includes('apitest') &&
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(requestOrigin);
      if (!allowedOrigins.has(normalizedRequestOrigin) && !isLocalTestOrigin) {
        return NextResponse.json({ error: 'Request origin is not allowed' }, { status: 403 });
      }
    }

    // Agent/consultant attribution comes only from verified session cookies —
    // never from client-sent ids, which could be forged to claim commissions.
    const cookieStore = await cookies();
    const agentToken = cookieStore.get('agent_token')?.value;
    const consultantToken = cookieStore.get('consultant_token')?.value;

    let agentId: string | null = null;
    let consultantId: string | null = null;
    if (agentToken) {
      try {
        const payload = jwt.verify(agentToken, JWT_SECRET);
        agentId = typeof payload === 'object' && typeof payload.id === 'string' ? payload.id : null;
      } catch {
        agentId = null;
      }
    }
    if (consultantToken) {
      try {
        const payload = jwt.verify(consultantToken, JWT_SECRET);
        consultantId = typeof payload === 'object' && typeof payload.id === 'string' ? payload.id : null;
      } catch {
        consultantId = null;
      }
    }
    bookingData.agentId = agentId;
    bookingData.consultantId = consultantId;

    // Reuse an existing pending booking for this orderId (e.g. the customer
    // retried after a decline and the component re-mounted) instead of
    // failing on the duplicate — its seat holds and booking already exist.
    const existingBooking = await prisma.booking.findFirst({ where: { orderId } });
    if (existingBooking && existingBooking.paymentStatus === 'paid') {
      return NextResponse.json({ error: 'This booking has already been paid.' }, { status: 409 });
    }
    if (existingBooking && (
      existingBooking.userEmail.toLowerCase() !== userEmail.trim().toLowerCase() ||
      existingBooking.tripId !== tripId ||
      Math.abs(existingBooking.totalPrice - Number(totalPrice)) > 0.01
    )) {
      return NextResponse.json({ error: 'Booking reference does not match the submitted booking.' }, { status: 409 });
    }
    if (existingBooking && existingBooking.paymentStatus !== 'pending') {
      return NextResponse.json({ error: 'This booking is no longer available for payment. Please start a new booking.' }, { status: 409 });
    }

    let booking;
    if (existingBooking) {
      booking = existingBooking;
    } else {
      // Set up reservations
      const departureSeats = normalizeSeats(Array.isArray(body.departureSeats) ? body.departureSeats : selectedSeats);
      const returnSeats = normalizeSeats(Array.isArray(body.returnSeats) ? body.returnSeats : []);
      if (!departureSeats || !returnSeats) {
        return NextResponse.json({ error: 'Invalid seat selection' }, { status: 400 });
      }
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      const reservationGroups: Array<{ tripId: string; seats: string[] }> = [
        { tripId, seats: departureSeats },
        ...(typeof body.returnTripId === 'string' ? [{ tripId: body.returnTripId, seats: returnSeats }] : []),
      ];
      const seatSourceByTrip = new Map(
        await Promise.all(reservationGroups.map(async (group) => [
          group.tripId,
          await resolveSeatSourceTripId(group.tripId),
        ] as const))
      );
      const releaseReservations = async () => {
        await Promise.all(
          Array.from(new Set(seatSourceByTrip.values())).map((seatSourceId) =>
            reservationService.deleteReservationsByReservedBy(seatSourceId, orderId)
          )
        );
      };
      for (const group of reservationGroups) {
        const seatSourceId = seatSourceByTrip.get(group.tripId)!;
        for (const seat of group.seats) {
          try {
            await reservationService.createReservation({ tripId: seatSourceId, seatNumber: String(seat), reservedBy: orderId, expiresAt });
          } catch (error) {
            if (
              error &&
              typeof error === 'object' &&
              'code' in error &&
              error.code === 'P2002'
            ) {
              await releaseReservations();
              return NextResponse.json({ error: `Seat ${seat} is no longer available.` }, { status: 409 });
            }
            throw error;
          }
        }
      }

      // Create DB Booking
      try {
        booking = await createBookingWithRetry(bookingData);
      } catch {
        await releaseReservations();
        return NextResponse.json({ error: 'Booking creation failed. Please try again.' }, { status: 500 });
      }

      if (!booking) {
        await releaseReservations();
        return NextResponse.json({ error: 'Booking creation failed. Please try again.' }, { status: 500 });
      }
    }

    // Initialize Cybersource — credentials come from env only. Fail fast if
    // they are not configured rather than silently using test credentials.
    const configObj: CybersourceConfig = {
      authenticationType: 'http_signature',
      runEnvironment,
      merchantID: merchantId,
      merchantKeyId: keyId,
      merchantsecretKey: secretKey,
      keyAlias: merchantId,
      keyPass: merchantId,
      keyFileName: merchantId,
      keysDirectory: './',
      logConfiguration: {
        enableLog: false,
        logFileName: 'cybs',
        logDirectory: 'log',
        logFileMaxSize: '5242880',
        loggingLevel: 'debug',
        enableMasking: true,
      },
    };

    const apiClient = new cybersourceRestApi.ApiClient();
    const instance = new cybersourceRestApi.UnifiedCheckoutCaptureContextApi(configObj, apiClient);

    // Accept the calling page's origin so deploy previews / dev domains work;
    // always include the configured app URL as well. Cybersource echoes these
    // origins into the checkout iframe's frame-ancestors CSP, so a missing
    // origin means the payment UI silently refuses to render. http://localhost
    // is only valid on the test environment — live rejects non-https origins.
    const targetOrigins = [
      ...new Set([configuredOrigin, requestOrigin ? new URL(requestOrigin).origin : null].filter(
        (origin): origin is string => Boolean(origin)
      )),
    ];

    const captureContextRequest = new cybersourceRestApi.GenerateUnifiedCheckoutCaptureContextRequest();
    captureContextRequest.targetOrigins = targetOrigins;
    captureContextRequest.country = 'BW';
    captureContextRequest.locale = 'en_US';
    // Pinned client version — 0.35 is the proven-working version for this
    // merchant account. Override via env to trial newer clients once
    // Cybersource enables them on the account.
    captureContextRequest.clientVersion = process.env.CYBERSOURCE_UC_CLIENT_VERSION || '0.35';
    captureContextRequest.allowedPaymentTypes = ['PANENTRY'];
    captureContextRequest.allowedCardNetworks = ['VISA', 'MASTERCARD', 'AMEX', 'DISCOVER'];
    // Required so up.complete() is allowed client-side; CAPTURE = authorize + capture
    captureContextRequest.completeMandate = { type: 'CAPTURE' };
    const userNameParts = userName.trim().split(/\s+/);
    captureContextRequest.data = {
      orderInformation: {
        amountDetails: {
          totalAmount: String(booking.totalPrice),
          currency: 'BWP',
        },
        billTo: {
          firstName: userNameParts[0],
          lastName: userNameParts.slice(1).join(' ') || 'N/A',
          email: userEmail,
          country: 'BW',
          address1: typeof userAddress === 'string' ? userAddress : 'Gaborone',
          administrativeArea: 'Gaborone',
          buildingNumber: '1',
          locality: 'Gaborone',
          postalCode: '0000',
          phoneNumber: (typeof userPhone === 'string' ? userPhone : '0000000000').replace(/\D/g, '').slice(0, 15),
        },
      },
      clientReferenceInformation: {
        code: orderId,
      },
    };

    const response = await new Promise((resolve, reject) => {
      instance.generateUnifiedCheckoutCaptureContext(captureContextRequest, (error, data) => {
        if (error) {
          console.error('Cybersource Error:', error);
          reject(error);
        } else {
          resolve(data);
        }
      });
    });

    return NextResponse.json({
      captureContext: response,
      orderId,
    });

  } catch (error) {
    console.error('CyberSource Session Error:', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'An unexpected error occurred. Please try again.' }, { status: 500 });
  }
}