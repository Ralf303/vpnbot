BEGIN;
-- CreateEnum
CREATE TYPE "GameStatus" AS ENUM ('active', 'expired', 'suspended', 'revoked');

-- CreateTable
CREATE TABLE "game_profiles" (
    "slot" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "display_name" VARCHAR(40) NOT NULL,
    "status" "GameStatus" NOT NULL DEFAULT 'active',
    "expires_at" TIMESTAMPTZ(3),
    "issued" BOOLEAN NOT NULL DEFAULT false,
    "sync_action" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "game_profiles_pkey" PRIMARY KEY ("slot")
);

-- CreateTable
CREATE TABLE "game_events" (
    "request_id" TEXT NOT NULL,
    "slot" INTEGER,
    "action" TEXT NOT NULL,
    "before_at" TIMESTAMPTZ(3),
    "after_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "game_events_pkey" PRIMARY KEY ("request_id")
);

-- CreateTable
CREATE TABLE "game_notices" (
    "slot" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "local_date" TEXT NOT NULL,
    "sent_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "game_notices_pkey" PRIMARY KEY ("slot","kind","local_date")
);

-- CreateIndex
CREATE INDEX "game_profiles_user_id_idx" ON "game_profiles"("user_id");

-- CreateIndex
CREATE INDEX "game_profiles_status_expires_at_idx" ON "game_profiles"("status", "expires_at");

-- CreateIndex
CREATE INDEX "game_events_action_created_at_idx" ON "game_events"("action", "created_at");

-- AddForeignKey
ALTER TABLE "game_profiles" ADD CONSTRAINT "game_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "game_notices" ADD CONSTRAINT "game_notices_slot_fkey" FOREIGN KEY ("slot") REFERENCES "game_profiles"("slot") ON DELETE CASCADE ON UPDATE CASCADE;

-- New server slots never overlap the legacy user IDs. Slot zero is the dedicated owner.
ALTER SEQUENCE game_profiles_slot_seq RESTART WITH 100000000 MAXVALUE 999999999;
ALTER TABLE game_profiles ADD CONSTRAINT game_slot_valid CHECK (
  (slot = 0 AND expires_at IS NULL AND status = 'active' AND issued AND sync_action IS NULL)
  OR (slot BETWEEN 1 AND 999999999 AND expires_at IS NOT NULL)
);
ALTER TABLE game_profiles ADD CONSTRAINT game_sync_valid CHECK (sync_action IN ('enable','resume','suspend','disable'));
COMMIT;
