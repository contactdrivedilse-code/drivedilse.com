ALTER TABLE public.cars
  ADD COLUMN IF NOT EXISTS vehicle_type text NOT NULL DEFAULT 'car';
