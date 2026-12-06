import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import cybersourceRestApi from 'cybersource-rest-client';
import { createBookingWithRetry } from '@/lib/retrybookingservice';
import * as reservationService from '@/lib/reservationService';
import { cookies } from 'next/headers';
import jwt from 'jsonwebtoken';

const AGENT_JWT_SECRET = process.env.JWT_SECRET || "topo123";
const CONSULTANT_JWT_SECRET = process.env.JWT_SECRET || "changeme-in-production";

export async function POST(request: NextRequest) {
  try {
    const body: any = await request.json();
    const { totalPrice, userName, userEmail, selectedSeats, tripId, userPhone, userAddress } = body;

    if (!tripId || !totalPrice || !userName || !userEmail || !selectedSeats?.length) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    const orderId = body.orderId || Math.floor(100000 + Math.random() * 900000).toString();
    const bookingData = { ...body, orderId };

    // Agent/consultant attribution comes only from verified session cookies —
    // never from client-sent ids, which could be forged to claim commissions.
    const cookieStore = await cookies();
    const agentToken = cookieStore.get('agent_token')?.value;
    const consultantToken = cookieStore.get('consultant_token')?.value;

    let agentId: string | null = null;
    let consultantId: string | null = null;
    if (agentToken) {
      try {
        const payload: any = jwt.verify(agentToken, AGENT_JWT_SECRET);
        agentId = payload?.id || null;
      } catch {
        agentId = null;
      }
    }
    if (consultantToken) {
      try {
        const payload: any = jwt.verify(consultantToken, CONSULTANT_JWT_SECRET);
        consultantId = payload?.id || null;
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

    let booking;
    if (existingBooking) {
      booking = existingBooking;
    } else {
      // Set up reservations
      const seatsArray = Array.isArray(selectedSeats)
        ? selectedSeats.map((s: any) => (typeof s === 'object' ? s?.seatNumber ?? s : s))
        : [];
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

      for (const seat of seatsArray) {
        try {
          await reservationService.createReservation({ tripId, seatNumber: String(seat), reservedBy: orderId, expiresAt });
        } catch (err: any) {
          if (err?.code === 'P2002' || /unique/i.test(err?.message || '')) {
            return NextResponse.json({ error: `Seat ${seat} is no longer available.` }, { status: 409 });
          }
          throw err;
        }
      }

      // Create DB Booking
      try {
        booking = await createBookingWithRetry(bookingData);
      } catch (err: any) {
        return NextResponse.json({ error: 'Booking creation failed. Please try again.' }, { status: 500 });
      }

      if (!booking) {
        return NextResponse.json({ error: 'Booking creation failed. Please try again.' }, { status: 500 });
      }
    }

    // Initialize Cybersource — credentials come from env only. Fail fast if
    // they are not configured rather than silently using test credentials.
    const merchantId = process.env.CYBERSOURCE_MERCHANT_ID;
    const keyId = process.env.CYBERSOURCE_KEY_ID;
    const secretKey = process.env.CYBERSOURCE_SECRET_KEY;
    if (!merchantId || !keyId || !secretKey) {
      console.error('[CAPTURE-CONTEXT] Missing Cybersource env config (CYBERSOURCE_MERCHANT_ID / CYBERSOURCE_KEY_ID / CYBERSOURCE_SECRET_KEY)');
      return NextResponse.json({ error: 'Payment gateway is not configured. Please try again later.' }, { status: 500 });
    }
    const configObj = {
      authenticationType: 'http_signature',
      runEnvironment: process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com',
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
    const runEnvironment = process.env.CYBERSOURCE_RUN_ENVIRONMENT || 'apitest.cybersource.com';
    const requestOrigin = request.headers.get('origin');
    const configuredUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://reecabus.co.bw';
    const sanitizedConfigured = configuredUrl.endsWith('/') ? configuredUrl.slice(0, -1) : configuredUrl;
    const isAllowedOrigin = (origin: string) =>
      /^https:\/\//.test(origin) ||
      (runEnvironment.includes('apitest') && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
    const sanitizedOrigin = requestOrigin && isAllowedOrigin(requestOrigin)
      ? requestOrigin.replace(/\/$/, '')
      : null;
    const targetOrigins = [...new Set([sanitizedOrigin, sanitizedConfigured].filter(Boolean))];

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
    (captureContextRequest as any).completeMandate = { type: 'CAPTURE' };
    captureContextRequest.data = {
      orderInformation: {
        amountDetails: {
          totalAmount: String(totalPrice),
          currency: 'BWP',
        },
        billTo: {
          firstName: userName.split(' ')[0] || userName,
          lastName: userName.split(' ')[1] || 'N/A',
          email: userEmail,
          country: 'BW',
          address1: userAddress || 'Gaborone',
          administrativeArea: 'Gaborone',
          buildingNumber: '1',
          locality: 'Gaborone',
          postalCode: '0000',
          phoneNumber: (userPhone || '0000000000').replace(/\D/g, '').slice(0, 15),
        },
      },
      clientReferenceInformation: {
        code: orderId,
      },
    };

    const response = await new Promise((resolve, reject) => {
      instance.generateUnifiedCheckoutCaptureContext(captureContextRequest, function(error: any, data: any, response: any) {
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

  } catch (error: any) {
    console.error('Cybersource Session Error:', error);
    return NextResponse.json({ error: 'An unexpected error occurred. Please try again.' }, { status: 500 });
  }
}