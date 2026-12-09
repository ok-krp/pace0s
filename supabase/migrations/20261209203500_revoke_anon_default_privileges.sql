-- Remove inherited anonymous ACLs from existing public objects and prevent
-- the postgres migration owner from granting them to future objects.
revoke all privileges on all tables in schema public from anon;
revoke all privileges on all sequences in schema public from anon;
revoke execute on all functions in schema public from anon;

alter default privileges in schema public
  revoke all on tables from anon;
alter default privileges in schema public
  revoke all on sequences from anon;
alter default privileges in schema public
  revoke execute on functions from anon;
