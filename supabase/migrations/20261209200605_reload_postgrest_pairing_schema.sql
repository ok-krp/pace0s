-- Ensure PostgREST refreshes the RPC return type after the void -> boolean change.
notify pgrst, 'reload schema';
