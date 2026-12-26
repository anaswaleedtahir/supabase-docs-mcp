-- Hybrid search for the search_docs tool: vector and keyword rankings of the same chunks, combined
-- with Reciprocal Rank Fusion (k = 60). match_doc_chunks stays for eval:threshold and for functions
-- deployed before this migration.
--
-- A keyword match adds up how rare each shared word is, because ts_rank treats every word alike and
-- "edge function" would drown out "npmrc". Words are compared one by one, never parsed as a tsquery,
-- so operators in the query text have no effect.
--
-- This reads every chunk instead of using the indexes. That takes about 15 ms for the 433 chunks
-- here; a docs set many times larger would need a limited candidate list from each index.
create function public.hybrid_search_doc_chunks(
  query_text text,
  query_embedding extensions.vector(384),
  match_count int default 5,
  min_similarity float default 0.0
)
returns table (
  id bigint,
  source_path text,
  title text,
  heading text,
  url text,
  content text,
  similarity float
)
language sql
stable
set search_path = ''
as $$
  with candidates as (
    select c.*, 1 - (c.embedding operator(extensions.<=>) query_embedding) as similarity
    from public.doc_chunks c
    where 1 - (c.embedding operator(extensions.<=>) query_embedding) >= min_similarity
  ),
  shared_words as (
    select
      c.id,
      ln(1 + (select count(*) from candidates)::float / count(*) over (partition by word.lexeme)) as rarity
    from candidates c, unnest(c.fts) word
    where word.lexeme in (select q.lexeme from unnest(to_tsvector('english', query_text)) q)
  ),
  by_keyword as (
    select s.id, rank() over (order by sum(s.rarity) desc) as position from shared_words s group by s.id
  ),
  by_meaning as (
    select c.id, rank() over (order by c.similarity desc) as position from candidates c
  )
  select c.id, c.source_path, c.title, c.heading, c.url, c.content, c.similarity
  from candidates c
  join by_meaning m on m.id = c.id
  left join by_keyword k on k.id = c.id
  order by 1.0 / (60 + m.position) + coalesce(1.0 / (60 + k.position), 0) desc, c.similarity desc, c.id
  limit least(greatest(match_count, 1), 20);
$$;

revoke all on function public.hybrid_search_doc_chunks(text, extensions.vector, int, float)
  from public, anon, authenticated, service_role;
grant execute on function public.hybrid_search_doc_chunks(text, extensions.vector, int, float)
  to anon, authenticated, service_role;
