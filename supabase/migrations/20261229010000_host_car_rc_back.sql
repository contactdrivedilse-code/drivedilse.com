ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS rc_back_doc_url text;
