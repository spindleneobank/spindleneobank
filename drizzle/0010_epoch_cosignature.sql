ALTER TABLE "epochs" ADD COLUMN "cosignature" text;--> statement-breakpoint
ALTER TABLE "epochs" ADD COLUMN "claims_address" text;--> statement-breakpoint
ALTER TABLE "epochs" ADD CONSTRAINT "epochs_claims_address_chk" CHECK (("epochs"."claims_address" is null or "epochs"."claims_address" ~ '^0x[0-9a-f]{40}$'));