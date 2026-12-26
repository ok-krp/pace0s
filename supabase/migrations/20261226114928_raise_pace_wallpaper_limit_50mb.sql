-- Raise the private custom-wallpaper object limit to 50 MiB.
-- Existing authenticated per-user Storage policies and MIME restrictions remain unchanged.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'pace-wallpapers',
  'pace-wallpapers',
  false,
  52428800,
  ARRAY['image/jpeg', 'image/png', 'image/webp']::text[]
)
ON CONFLICT (id) DO UPDATE SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
