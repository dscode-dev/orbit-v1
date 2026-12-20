CREATE TABLE "customer_registration_invites" (
    "id" UUID NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "created_by_id" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_registration_invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "customer_registration_invites_token_hash_key" ON "customer_registration_invites"("token_hash");
CREATE INDEX "customer_registration_invites_created_by_id_idx" ON "customer_registration_invites"("created_by_id");

ALTER TABLE "customers" ADD COLUMN "registration_invite_id" UUID;
CREATE UNIQUE INDEX "customers_registration_invite_id_key" ON "customers"("registration_invite_id");

ALTER TABLE "customer_registration_invites" ADD CONSTRAINT "customer_registration_invites_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "customers" ADD CONSTRAINT "customers_registration_invite_id_fkey" FOREIGN KEY ("registration_invite_id") REFERENCES "customer_registration_invites"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
