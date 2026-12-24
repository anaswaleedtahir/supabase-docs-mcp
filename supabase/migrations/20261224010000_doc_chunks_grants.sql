-- Hosted projects do not give the API roles access to new tables, while a local stack does.
-- Spell the access out, so both behave the same: everyone may read, only the secret key may write.
revoke all on public.doc_chunks from public, anon, authenticated;
grant select on public.doc_chunks to anon, authenticated;
grant select, insert, update, delete on public.doc_chunks to service_role;
