-- Phase D: host financial details (PAN/GSTIN, alongside the bank fields
-- Phase C already added) for tax/compliance reporting, and the link from a
-- host's pre-listing host_cars row to the live `cars` row it became once
-- approved — needed so the host dashboard can pause/resume the correct
-- public listing (a host can have several host_cars rows, each becoming its
-- own independent cars row via "Approve & List").
ALTER TABLE public.hosts
  ADD COLUMN IF NOT EXISTS pan   text,
  ADD COLUMN IF NOT EXISTS gstin text;

ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS listed_car_id text REFERENCES public.cars(id);
