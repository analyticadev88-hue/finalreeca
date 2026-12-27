CREATE TABLE "PaymentAudit" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "reason" TEXT,
    "gatewayStatus" TEXT,
    "transactionId" TEXT,
    "retryable" BOOLEAN,
    "expectedAmount" DOUBLE PRECISION,
    "actorId" TEXT,
    "actorName" TEXT,
    "actorEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAudit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PaymentAudit_bookingId_createdAt_idx"
ON "PaymentAudit"("bookingId", "createdAt");

ALTER TABLE "PaymentAudit"
ADD CONSTRAINT "PaymentAudit_bookingId_fkey"
FOREIGN KEY ("bookingId") REFERENCES "Booking"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
