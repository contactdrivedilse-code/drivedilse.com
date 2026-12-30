-- Host referral program: each host gets a short code; a new host can be
-- credited to whichever existing host referred them.
ALTER TABLE public.hosts
  ADD COLUMN IF NOT EXISTS referral_code text UNIQUE,
  ADD COLUMN IF NOT EXISTS referred_by_host_id uuid REFERENCES public.hosts(id) ON DELETE SET NULL;

-- Lets a host's support ticket be tagged as theirs, so the admin panel can
-- tell a host ticket apart from a guest ticket, and a host can see only
-- their own tickets from the dashboard.
ALTER TABLE public.support_tickets
  ADD COLUMN IF NOT EXISTS host_id uuid REFERENCES public.hosts(id) ON DELETE SET NULL;
