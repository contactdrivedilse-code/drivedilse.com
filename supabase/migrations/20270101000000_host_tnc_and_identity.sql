ALTER TABLE public.hosts
  ADD COLUMN IF NOT EXISTS tnc_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS id_proof_type text,
  ADD COLUMN IF NOT EXISTS id_proof_number text,
  ADD COLUMN IF NOT EXISTS id_proof_doc_url text,
  ADD COLUMN IF NOT EXISTS id_proof_status text NOT NULL DEFAULT 'pending';
