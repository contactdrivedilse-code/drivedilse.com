ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS host_cancellation_penalty numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS host_cancelled_at timestamptz;
