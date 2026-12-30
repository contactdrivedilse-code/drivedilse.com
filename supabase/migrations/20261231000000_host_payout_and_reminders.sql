ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS host_payout_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS host_payout_at timestamptz;

ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS last_doc_reminder_at timestamptz;
