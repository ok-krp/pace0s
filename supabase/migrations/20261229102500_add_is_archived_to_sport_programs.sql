ALTER TABLE public.sport_programs
ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;
