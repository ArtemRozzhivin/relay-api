-- Emails were compared as typed, so Bob@x.com and bob@x.com were two accounts.
-- They come in lower-cased now (accountEmail); this brings the stored ones in
-- line and has the database refuse any other. If two rows differ only in case,
-- the UPDATE fails on the unique index and the migration stops: which of the
-- two accounts to keep is a person's decision, not this file's.
UPDATE "User" SET "email" = lower("email") WHERE "email" <> lower("email");

ALTER TABLE "User" ADD CONSTRAINT "User_email_lower_case"
  CHECK ("email" = lower("email"));
