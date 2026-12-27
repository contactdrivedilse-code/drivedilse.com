-- Phase B: public host signup flow collects a few reference photos of the
-- car alongside the RC. Additive column only — host_cars/hosts/host-docs
-- already exist from Phase A (20261227000000_host_marketplace_foundation.sql).
ALTER TABLE public.host_cars
  ADD COLUMN IF NOT EXISTS photo_urls text[] NOT NULL DEFAULT '{}';
