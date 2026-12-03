-- L-4: one x402_reversal per job. Drop extra reversals a race already wrote, but only those no epoch tree has used
-- yet (epoch is null); a duplicate already in a built tree makes this migration fail, for the owner to resolve.
DELETE FROM "earning_events" e
USING (
	SELECT tableoid AS tid, ctid AS cid, row_number() OVER (PARTITION BY "job_id", "ts" ORDER BY "epoch" NULLS LAST) AS rn
	FROM "earning_events"
	WHERE "kind" = 'x402_reversal'
) d
WHERE e.tableoid = d.tid AND e.ctid = d.cid AND d.rn > 1 AND e."epoch" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "earning_events_x402_reversal_job_uq" ON "earning_events" USING btree ("job_id","ts") WHERE "earning_events"."kind" = 'x402_reversal';
