ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS vehicle_type text NOT NULL DEFAULT 'car';
