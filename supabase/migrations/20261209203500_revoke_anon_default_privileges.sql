-- Remove inherited anonymous ACLs from existing public objects and prevent
-- the postgres migration owner from granting them to future objects.
revoke all privileges on all tables in schema public from public, anon;
revoke all privileges on all sequences in schema public from public, anon;
revoke execute on all functions in schema public from public, anon;

alter default privileges in schema public
  revoke all on tables from public, anon;
alter default privileges in schema public
  revoke all on sequences from public, anon;
alter default privileges in schema public
  revoke execute on functions from public, anon;
