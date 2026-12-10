CREATE TABLE "game_migrations" (
  "slot" INTEGER PRIMARY KEY CHECK ("slot" >= 0),
  "retire_at" TIMESTAMPTZ(3)
);
