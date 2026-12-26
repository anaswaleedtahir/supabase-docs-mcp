-- Docs table for the search_docs tool.
-- gte-small (built into Supabase Edge Functions) returns 384-dimension vectors.

create extension if not exists vector with schema extensions;

create table public.doc_chunks (
  id bigint primary key generated always as identity,
  source_path text not null,            -- e.g. guides/functions/secrets.mdx
  title text not null,                  -- page title from frontmatter
  heading text,                         -- nearest section heading above the chunk
  url text not null,                    -- public docs URL, returned as the citation
  chunk_index int not null,             -- position of the chunk within its page
  content text not null,
  checksum text not null,               -- sha256 of content, so re-runs skip unchanged chunks
  embedding extensions.vector(384) not null,
  fts tsvector generated always as (to_tsvector('english', title || ' ' || coalesce(heading, '') || ' ' || content)) stored,
  created_at timestamptz not null default now(),
  unique (source_path, chunk_index)
);

-- Cosine distance; HNSW works on an empty table and needs no tuning at this size.
create index doc_chunks_embedding_idx on public.doc_chunks
  using hnsw (embedding extensions.vector_cosine_ops);

-- Keyword index. Unused for now: hybrid_search_doc_chunks reads every chunk, which is fast enough at this size.
create index doc_chunks_fts_idx on public.doc_chunks using gin (fts);

-- The docs are public: anyone may read, only the secret key (which bypasses RLS) may write.
alter table public.doc_chunks enable row level security;

create policy "Docs are readable by everyone"
  on public.doc_chunks for select
  to anon, authenticated
  using (true);

-- Semantic search used by the search_docs tool.
create or replace function public.match_doc_chunks(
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
  select
    c.id, c.source_path, c.title, c.heading, c.url, c.content,
    1 - (c.embedding operator(extensions.<=>) query_embedding) as similarity
  from public.doc_chunks c
  where 1 - (c.embedding operator(extensions.<=>) query_embedding) >= min_similarity
  order by c.embedding operator(extensions.<=>) query_embedding
  limit least(greatest(match_count, 1), 20);
$$;

grant execute on function public.match_doc_chunks(extensions.vector, int, float) to anon, authenticated;
