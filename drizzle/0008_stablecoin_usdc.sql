ALTER TABLE "api_keys" RENAME COLUMN "monthly_cap_usdg_micros" TO "monthly_cap_usdc_micros";--> statement-breakpoint
ALTER TABLE "buyer_balances" RENAME COLUMN "balance_usdg_micros" TO "balance_usdc_micros";--> statement-breakpoint
ALTER TABLE "buyer_balances" RENAME COLUMN "reserved_usdg_micros" TO "reserved_usdc_micros";--> statement-breakpoint
ALTER TABLE "buyer_ledger" RENAME COLUMN "usdg_micros" TO "usdc_micros";--> statement-breakpoint
ALTER TABLE "claims" RENAME COLUMN "amount_usdg_micros" TO "amount_usdc_micros";--> statement-breakpoint
ALTER TABLE "earning_events" RENAME COLUMN "usdg_micros" TO "usdc_micros";--> statement-breakpoint
ALTER TABLE "epoch_balances" RENAME COLUMN "cumulative_usdg_micros" TO "cumulative_usdc_micros";--> statement-breakpoint
ALTER TABLE "epochs" RENAME COLUMN "total_earned_usdg_micros" TO "total_earned_usdc_micros";--> statement-breakpoint
ALTER TABLE "floor_payments" RENAME COLUMN "usdg_micros" TO "usdc_micros";--> statement-breakpoint
ALTER TABLE "jobs" RENAME COLUMN "buyer_usdg_micros" TO "buyer_usdc_micros";--> statement-breakpoint
ALTER TABLE "jobs" RENAME COLUMN "provider_usdg_micros" TO "provider_usdc_micros";--> statement-breakpoint
ALTER TABLE "rate_card" RENAME COLUMN "provider_usdg_micros_per_unit" TO "provider_usdc_micros_per_unit";--> statement-breakpoint
ALTER TABLE "rate_card" RENAME COLUMN "buyer_usdg_micros_per_unit" TO "buyer_usdc_micros_per_unit";--> statement-breakpoint
ALTER TABLE "buyer_balances" DROP CONSTRAINT "buyer_balances_reserved_chk";--> statement-breakpoint
ALTER TABLE "buyer_balances" DROP CONSTRAINT "buyer_balances_available_chk";--> statement-breakpoint
ALTER TABLE "buyer_balances" ADD CONSTRAINT "buyer_balances_reserved_chk" CHECK ("buyer_balances"."reserved_usdc_micros" >= 0);--> statement-breakpoint
ALTER TABLE "buyer_balances" ADD CONSTRAINT "buyer_balances_available_chk" CHECK ("buyer_balances"."balance_usdc_micros" - "buyer_balances"."reserved_usdc_micros" >= 0);