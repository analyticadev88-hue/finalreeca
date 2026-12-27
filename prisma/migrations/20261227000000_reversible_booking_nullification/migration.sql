ALTER TABLE "Booking"
ADD COLUMN "nullifiedAt" TIMESTAMP(3),
ADD COLUMN "nullifiedPassengers" JSONB,
ADD COLUMN "reinstatedAt" TIMESTAMP(3);
