-- Supabase default function privileges can grant anon directly; remove that ACL explicitly.
revoke all on function public.join_pairing_session(uuid,text,uuid,jsonb) from anon, public;
grant execute on function public.join_pairing_session(uuid,text,uuid,jsonb) to authenticated;
