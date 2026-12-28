-- Optional pickup location a host can note against their own car, shown on
-- the host dashboard's car-detail screen. Host-facing only — not surfaced
-- to guests or copied into the public cars row on "Approve & List".
ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS pickup_address text;
