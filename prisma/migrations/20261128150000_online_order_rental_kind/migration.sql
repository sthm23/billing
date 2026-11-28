-- CreateEnum
CREATE TYPE "OnlineOrderKind" AS ENUM ('SALE', 'RENTAL');

-- AlterTable
ALTER TABLE "online_orders" ADD COLUMN     "endDate" TIMESTAMP(3),
ADD COLUMN     "kind" "OnlineOrderKind" NOT NULL DEFAULT 'SALE',
ADD COLUMN     "plannedDays" INTEGER,
ADD COLUMN     "startDate" TIMESTAMP(3);
