-- Admin "Reject" for a restaurant waiting to be published (2026-11-22).
--
-- An admin can send an approved, unpublished restaurant back to its owner with
-- a reason. The owner fixes it in the partner app and taps Send for review,
-- which clears the rejection and stamps publishResubmittedAt; publishing also
-- clears it. A rejection is OPEN while publishRejectionReason and
-- publishRejectedAt are both set (packages/domain/src/publishRejection.ts).
--
-- Nullable, additive and idempotent: safe to run twice. The edge functions
-- tolerate these columns being absent (they read them in a separate query and
-- treat "column does not exist" as "no rejection"), so the order of deploy and
-- migration does not break publishing or the partner app, but Reject and Send
-- for review only work once this has been applied.

alter table public."RestaurantApproval"
  add column if not exists "publishRejectionReason" text,
  add column if not exists "publishRejectedAt" timestamp(3),
  add column if not exists "publishRejectedByUid" text,
  add column if not exists "publishResubmittedAt" timestamp(3);

-- Same treatment as approvedByUid: deleting the admin's account keeps the
-- rejection and forgets who wrote it (docs/account-deletion-design.md).
do $$
begin
  alter table public."RestaurantApproval"
    add constraint "RestaurantApproval_publishRejectedByUid_fkey"
    foreign key ("publishRejectedByUid") references public."UserAccount"("uid")
    on delete set null on update cascade;
exception
  when duplicate_object then null;
end $$;
