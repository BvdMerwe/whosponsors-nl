-- DropIndex
DROP INDEX "Company_registrationNumber_key";

-- DropIndex
DROP INDEX "Company_tradeName_key";

-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "lastSeenAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Company_registrationNumber_idx" ON "Company"("registrationNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Company_tradeName_registrationNumber_key" ON "Company"("tradeName", "registrationNumber");

