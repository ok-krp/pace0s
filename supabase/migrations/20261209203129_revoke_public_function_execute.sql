-- Remove legacy PostgreSQL PUBLIC EXECUTE grants that still make invoker
-- helpers callable by anon, and prevent future public functions inheriting them.
revoke execute on all functions in schema public from public, anon;
alter default privileges in schema public
  revoke execute on functions from public, anon;
