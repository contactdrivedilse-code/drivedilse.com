-- Lets a host request to unlist their own listed car from their dashboard;
-- the request just flags the row for admin review (set/cleared by the
-- admin panel) rather than deleting the public cars row directly — the
-- actual delete stays an admin-only action (POST /admin/hosts/cars/:id/unlist).
ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS unlist_requested_at timestamptz;
