-- Migration 007: prevent public execution of the internal SECURITY DEFINER helper.
-- The API uses the service role; anon/authenticated clients must not invoke this function.
revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
