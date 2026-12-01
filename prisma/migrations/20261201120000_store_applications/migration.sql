
-- CreateEnum
CREATE TYPE "StoreApplicationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "BusinessKind" AS ENUM ('CLOTHES', 'TOOLS', 'BUILDING', 'RENTAL', 'FOOD', 'OTHER');

-- CreateEnum
CREATE TYPE "ApplicationUserOutcome" AS ENUM ('CREATED', 'UPGRADED_CUSTOMER');

-- CreateTable
CREATE TABLE "store_applications" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "status" "StoreApplicationStatus" NOT NULL DEFAULT 'PENDING',
    "storeName" TEXT NOT NULL,
    "businessKind" "BusinessKind" NOT NULL,
    "city" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "inn" TEXT,
    "ownerFullName" TEXT NOT NULL,
    "ownerPhone" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "comment" TEXT,
    "startCode" TEXT NOT NULL,
    "statusTokenHash" TEXT NOT NULL,
    "telegramChatId" TEXT,
    "telegramUsername" TEXT,
    "telegramLanguage" TEXT,
    "phoneVerifiedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "rejectFields" TEXT[],
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "storeId" TEXT,
    "approvedUserId" TEXT,
    "userOutcome" "ApplicationUserOutcome",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "store_applications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "store_applications_number_key" ON "store_applications"("number");

-- CreateIndex
CREATE UNIQUE INDEX "store_applications_startCode_key" ON "store_applications"("startCode");

-- CreateIndex
CREATE UNIQUE INDEX "store_applications_storeId_key" ON "store_applications"("storeId");

-- CreateIndex
CREATE INDEX "store_applications_status_createdAt_idx" ON "store_applications"("status", "createdAt");

-- CreateIndex
CREATE INDEX "store_applications_ownerPhone_idx" ON "store_applications"("ownerPhone");

-- CreateIndex
CREATE INDEX "store_applications_login_idx" ON "store_applications"("login");


-- CreateIndex
CREATE INDEX "store_applications_telegramChatId_idx" ON "store_applications"("telegramChatId");

-- Application numbers are shown as A-1001, A-1002, ...
ALTER SEQUENCE "store_applications_number_seq" RESTART WITH 1001;
