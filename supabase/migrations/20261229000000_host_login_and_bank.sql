-- Phase C: host login (email OTP, same pattern as guest auth) + bank
-- details for payouts + the link that lets an approved host_cars row
-- become a real, bookable cars row.
--
-- otp/otp_expiry/otp_attempts/otp_attempts_locked_until mirror the exact
-- columns `profiles` already uses for its own OTP login (see
-- 20260619010000_email_otp_identity.sql and 20260722010000_otp_rate_limiting.sql).
ALTER TABLE public.hosts
  ADD COLUMN IF NOT EXISTS otp                       text,
  ADD COLUMN IF NOT EXISTS otp_expiry                 timestamptz,
  ADD COLUMN IF NOT EXISTS otp_attempts               int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS otp_attempts_locked_until  timestamptz,
  ADD COLUMN IF NOT EXISTS bank_account_holder        text,
  ADD COLUMN IF NOT EXISTS bank_account_number        text,
  ADD COLUMN IF NOT EXISTS bank_ifsc                  text,
  ADD COLUMN IF NOT EXISTS upi_id                     text;

-- Nullable: most existing cars are company-owned and have no host. Set only
-- when an admin runs "Approve & List" on a verified host_cars row.
ALTER TABLE public.cars
  ADD COLUMN IF NOT EXISTS host_id uuid REFERENCES public.hosts(id);

CREATE INDEX IF NOT EXISTS idx_cars_host_id ON public.cars (host_id) WHERE host_id IS NOT NULL;

-- Email is now the host login key (host-auth looks a host up by email), so
-- it must be unique the same way profiles_email_unique_idx already is.
CREATE UNIQUE INDEX IF NOT EXISTS hosts_email_unique_idx
  ON public.hosts (lower(email))
  WHERE email IS NOT NULL AND email <> '';
