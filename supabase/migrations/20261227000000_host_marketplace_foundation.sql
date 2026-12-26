-- Host marketplace, Phase A: internal-only foundation.
--
-- Adds a host/host_cars CRM plus a roadmap checklist, entirely additive —
-- no existing table is touched. These tables back a new admin-only "Hosts"
-- tab (gated by the existing role==="admin" check, same as every other
-- admin-only route/tab) and have no public-facing surface at all yet.
--
-- Kept deliberately separate from `cars`/`bookings` so the live self-drive
-- fleet and booking flow cannot be affected by anything here.

CREATE TABLE IF NOT EXISTS public.hosts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  phone            text,
  email            text,
  city             text,
  program          text NOT NULL DEFAULT 'direct' CHECK (program IN ('assured', 'direct')),
  commission_pct   numeric NOT NULL DEFAULT 20,
  status           text NOT NULL DEFAULT 'lead'
                     CHECK (status IN ('lead', 'contacted', 'docs_pending', 'verified', 'active', 'paused', 'delisted')),
  source           text,
  pan              text,
  gstin            text,
  reliability_score numeric NOT NULL DEFAULT 100,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hosts_status ON public.hosts (status);
CREATE INDEX IF NOT EXISTS idx_hosts_program ON public.hosts (program);

CREATE TABLE IF NOT EXISTS public.host_cars (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_id            uuid NOT NULL REFERENCES public.hosts(id) ON DELETE CASCADE,
  name               text NOT NULL,
  category           text,
  fuel               text DEFAULT 'Petrol',
  seats              int DEFAULT 5,
  transmission       text DEFAULT 'Manual',
  price_per_day      int,
  registration_number text,
  plate_type         text CHECK (plate_type IN ('private', 'commercial', 'taxi')),
  rc_expiry          date,
  insurance_expiry   date,
  puc_expiry         date,
  fitness_expiry     date,
  rc_doc_url         text,
  insurance_doc_url  text,
  puc_doc_url        text,
  fitness_doc_url    text,
  gps_fitted         boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'pending_docs', 'verified', 'active', 'paused', 'delisted')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_host_cars_host_id ON public.host_cars (host_id);
CREATE INDEX IF NOT EXISTS idx_host_cars_status ON public.host_cars (status);

CREATE TABLE IF NOT EXISTS public.host_roadmap_checklist (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phase      text NOT NULL CHECK (phase IN ('setup', 'trust_stack', 'direct_launch', 'reliability', 'cabs_travel')),
  sort_order int NOT NULL DEFAULT 0,
  item       text NOT NULL,
  done       boolean NOT NULL DEFAULT false,
  done_at    timestamptz
);

-- Private bucket for host car documents (RC/insurance/PUC/fitness) — private
-- from day one, kept entirely separate from the company's own `car-docs`
-- bucket. Signed on read, same as kyc/checkin/car-docs.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('host-docs', 'host-docs', false, 10485760, ARRAY['application/pdf','image/jpeg','image/jpg','image/png','image/webp'])
ON CONFLICT (id) DO NOTHING;

-- Default-deny RLS, matching every other table in this project: service role
-- (edge functions) only, zero policies, anon/authenticated get nothing.
ALTER TABLE public.hosts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hosts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.hosts FROM anon, authenticated;

ALTER TABLE public.host_cars ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.host_cars FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_cars FROM anon, authenticated;

ALTER TABLE public.host_roadmap_checklist ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.host_roadmap_checklist FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.host_roadmap_checklist FROM anon, authenticated;

-- Seed the roadmap checklist from the partner proposal's own Section 9/10
-- (90-day roadmap + fortnightly work plan), so the tool is useful on day one.
INSERT INTO public.host_roadmap_checklist (phase, sort_order, item) VALUES
  ('setup', 1,  'Appoint a motor-vehicles lawyer on retainer'),
  ('setup', 2,  'Appoint a chartered accountant on retainer'),
  ('setup', 3,  'Shortlist payment aggregators (Razorpay Route, Cashfree, PayU) and request proposals'),
  ('setup', 4,  'Shortlist trip-protection insurers and request proposals'),
  ('setup', 5,  'Set the 90-day budget'),
  ('setup', 6,  'Choose the two or three launch cities'),
  ('setup', 7,  'Sign up a GPS and immobiliser vendor'),
  ('setup', 8,  'Write the 30-point pre-trip checklist and the rescue playbook'),
  ('setup', 9,  'Choose vendors for KYC (Sarathi/DigiLocker/Vahan API), masked calling, and GPS data'),
  ('setup', 10, 'Design the host sign-up and guest booking flow'),
  ('setup', 11, 'Set up the weekly KPI dashboard with baseline numbers'),

  ('trust_stack', 1, 'Sign the payment aggregator for escrow, deposits and split payouts'),
  ('trust_stack', 2, 'Receive first drafts of Host Participation Agreement, Guest Terms of Use, per-trip Vehicle Sharing Agreement'),
  ('trust_stack', 3, 'Publish terms of service and privacy policy; appoint a grievance officer'),
  ('trust_stack', 4, 'Finalise the plain Hindi/English host risk disclosure'),
  ('trust_stack', 5, 'Confirm GST treatment of commission, fees and packages with the CA'),
  ('trust_stack', 6, 'Fit GPS in every Assured car'),
  ('trust_stack', 7, 'Set aside the Assured buffer fleet'),
  ('trust_stack', 8, 'Run two live rescue drills (replacement car within 2 hours)'),
  ('trust_stack', 9, 'Sign up the first 20 invite-only Direct hosts'),
  ('trust_stack', 10, 'Launch host sign-up with the risk-disclosure checkbox'),
  ('trust_stack', 11, 'Go live with KYC checks: licence (Sarathi), identity (DigiLocker), liveness selfie, RC/insurance/PUC (Vahan)'),
  ('trust_stack', 12, 'Go live with escrow, deposits, and e-signed trip agreements'),
  ('trust_stack', 13, 'Turn on masked calling and chat filters (block phone numbers/UPI IDs)'),
  ('trust_stack', 14, 'Gate 1: contracts and trip protection live, rescue tested within 2 hours'),

  ('direct_launch', 1, 'Sign the trip-protection insurer on a contractual liability policy'),
  ('direct_launch', 2, 'Launch affiliate partnerships for stays and itineraries'),
  ('direct_launch', 3, 'Finalise the penalty and fee schedule'),
  ('direct_launch', 4, 'Onboard hosts to reach 60 active Direct hosts'),
  ('direct_launch', 5, 'Start the nightly 8pm availability check-in with hosts'),
  ('direct_launch', 6, 'Line up partner fleet operators as last-resort rescue backup'),
  ('direct_launch', 7, 'Launch in-app handover (OTP, photos, fuel) with trip protection per booking ID'),
  ('direct_launch', 8, 'Ship two-way calendar sync and v1 of the free DriveDilSe Fleet app'),

  ('reliability', 1, 'Launch DilSe Miles for guests and host loyalty tiers (18-19% commission)'),
  ('reliability', 2, 'Start guest marketing for Direct inventory'),
  ('reliability', 3, 'Check margin per booking against the ₹730 illustrative target'),
  ('reliability', 4, 'Reach 100 active Direct hosts'),
  ('reliability', 5, 'Run the first round of mystery shopping'),
  ('reliability', 6, 'Put underperforming hosts on improvement plans'),
  ('reliability', 7, 'Launch the host referral offer'),
  ('reliability', 8, 'Switch on 3-hour car-ready confirmation, auto-reassignment, host reliability score'),
  ('reliability', 9, 'Turn on automatic e-challan/FASTag matching to bookings'),
  ('reliability', 10, 'Gate 2: host cancellations below 2%, Direct is 25% of bookings'),

  ('cabs_travel', 1, 'Set outstation fares and route pricing for the five launch routes'),
  ('cabs_travel', 2, 'Draft commercial terms for cab operators and destination vendors'),
  ('cabs_travel', 3, 'Recruit 30-50 cabs with All India Tourist Permits'),
  ('cabs_travel', 4, 'Map vendors in the first three destinations'),
  ('cabs_travel', 5, 'Build the cab booking flow, driver app and dispatch engine'),
  ('cabs_travel', 6, 'Add cab cross-sell inside the self-drive booking journey'),
  ('cabs_travel', 7, 'Launch cab campaigns to past self-drive guests'),
  ('cabs_travel', 8, 'Sign vendor partners in three destinations'),
  ('cabs_travel', 9, 'Hire part-time destination leads'),
  ('cabs_travel', 10, 'Grow Direct to 250 active hosts'),
  ('cabs_travel', 11, 'Launch upsell triggers for stays and experiences'),
  ('cabs_travel', 12, 'Add bypass signals to the dashboard (repeat-guest rate, unbooked GPS km, extensions/trip)'),
  ('cabs_travel', 13, 'Gate 3: 5% of bookings add a cab, 8% take a travel add-on, bypass signals flat or falling')
ON CONFLICT DO NOTHING;
