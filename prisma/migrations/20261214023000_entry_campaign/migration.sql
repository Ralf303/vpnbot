-- CreateTable
CREATE TABLE "entry_campaigns" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "sendAt" TIMESTAMPTZ(3) NOT NULL,
    "until" TIMESTAMPTZ(3) NOT NULL,
    "startedAt" TIMESTAMPTZ(3),
    "canceledAt" TIMESTAMPTZ(3),
    "reportedAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),

    CONSTRAINT "entry_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "entry_invites" (
    "token" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "telegramId" TEXT NOT NULL,
    "files" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMPTZ(3) NOT NULL,
    "messageId" INTEGER,

    CONSTRAINT "entry_invites_pkey" PRIMARY KEY ("token")
);

-- CreateIndex
CREATE UNIQUE INDEX "entry_invites_campaignId_userId_key" ON "entry_invites"("campaignId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "entry_invites_campaignId_telegramId_key" ON "entry_invites"("campaignId", "telegramId");

-- AddForeignKey
ALTER TABLE "entry_invites" ADD CONSTRAINT "entry_invites_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "entry_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
