-- NULL denotes permanent access. Existing subscriptions retain their dates.
ALTER TABLE "vpn_configs"
  ALTER COLUMN "expires_at" DROP NOT NULL,
  ALTER COLUMN "hidden_at" DROP NOT NULL;
