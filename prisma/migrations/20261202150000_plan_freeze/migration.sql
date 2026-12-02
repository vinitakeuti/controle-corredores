-- AlterTable
ALTER TABLE "User" ADD COLUMN     "planFreezeAccess" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "frozenAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "PlanFreeze" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startsOn" TIMESTAMP(3) NOT NULL,
    "expectedEndOn" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),
    "pausedBillingAt" TIMESTAMP(3),
    "endedOn" TIMESTAMP(3),
    "resumedBillingAt" TIMESTAMP(3),
    "canceledAt" TIMESTAMP(3),
    "reason" TEXT,
    "canceledRecurrences" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdByName" TEXT NOT NULL,
    "endedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanFreeze_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlanFreeze_subscriptionId_createdAt_idx" ON "PlanFreeze"("subscriptionId", "createdAt");

-- CreateIndex
CREATE INDEX "PlanFreeze_startsOn_appliedAt_idx" ON "PlanFreeze"("startsOn", "appliedAt");

-- CreateIndex
CREATE INDEX "PlanFreeze_expectedEndOn_endedOn_idx" ON "PlanFreeze"("expectedEndOn", "endedOn");

-- AddForeignKey
ALTER TABLE "PlanFreeze" ADD CONSTRAINT "PlanFreeze_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFreeze" ADD CONSTRAINT "PlanFreeze_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

