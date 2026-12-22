-- Keep who wrote an article, and their rank, out of the public Data API.
--
-- news_articles stores the byline as it was when the article was saved. The site
-- hides a rank when it renders the page, so a staff member hidden from the public
-- reads "News Publisher" there. 041 still granted the stored columns to the two
-- browser roles, so anyone could ask the Data API for the saved rank, and for the
-- original author of an article published as "Mazora Team".
--
-- The site reads news through DATABASE_URL and the service role only, so nothing
-- it shows depends on these grants. It works with or without this applied, so
-- the order of deploy and migration does not matter.
--
-- The table grant goes first: column revokes do nothing while it exists.
--
-- Safe to re-run.

begin;

set local lock_timeout = '5s';

revoke select on public.news_articles from anon, authenticated;
revoke select (
  author_id, author_name, author_role, author_avatar_url,
  discord_message_id, discord_author, discord_author_role, discord_author_avatar_url
) on public.news_articles from anon, authenticated;

grant select (
  id, title, slug, excerpt, content, featured_image, category, status,
  published_at, created_at, updated_at, source, publisher_mode,
  team_avatar_url, read_time_minutes
) on public.news_articles to anon, authenticated;

commit;
