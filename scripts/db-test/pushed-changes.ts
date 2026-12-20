/**
 * What production had that the numbered migrations do not describe: some tables
 * were first created with `drizzle-kit push` or changed by hand (see "Note on
 * migration history" in the README). Keyed by the migration that first depends
 * on each; run just before it, by run.ts only.
 */
export const PUSHED_CHANGES: Record<string, string> = {
  "008": `
    -- 001's enum-returning version never reached production.
    drop function public.current_user_role() cascade;

    drop table public.gallery_images cascade;
    create table public.gallery_images (
      id uuid primary key default gen_random_uuid(),
      title text not null, description text, image_url text not null, thumbnail_url text,
      category text not null default 'community', author_id uuid, author_name text,
      status text not null default 'pending', featured boolean not null default false,
      likes_count integer not null default 0,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );

    drop table public.news_articles cascade;
    create table public.news_articles (
      id uuid primary key default gen_random_uuid(),
      title text not null, slug text not null, excerpt text, content text, featured_image text,
      category text not null default 'Announcements', status text not null default 'published',
      author_id uuid, author_name text,
      published_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create unique index news_slug_idx on public.news_articles (slug);

    -- Holds "offline:<name>" as well as real UUIDs. 004's function is gone too.
    drop function if exists public.link_verified_minecraft_account cascade;
    alter table public.minecraft_accounts alter column minecraft_uuid type text;
  `,
  // Created by Supabase's own "enable RLS on new tables" option.
  "044": `create or replace function public.rls_auto_enable() returns event_trigger language plpgsql as $$ begin end $$;`,
};
