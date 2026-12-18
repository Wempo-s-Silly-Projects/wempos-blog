-- SPDX-FileCopyrightText: 2026 ItsWempo
-- SPDX-License-Identifier: AGPL-3.0-or-later
-- D1 is now the only home for posts: this copies the two posts that used to
-- live in the repo's posts/ folder into the posts table, word for word, with
-- their original dates (so their /posts/<slug>/ links don't change). Skips a
-- slug that's already there instead of failing.

INSERT INTO posts (slug, title, summary, body, status, published_on, created_at, updated_at)
VALUES ('forum-hiccup', 'the forum had a moment 😅 (it''s back now)', 'posts didn''t load for most of dec 17. nothing was lost, and the fix is already live.', 'heyy, so if [Wempo''s Forum](https://wempos-forum.com/) wouldn''t load posts for you on dec 17, that was us. sorry!!

we ran out of our free daily database reads (our own test traffic ate most of it, oops), so posts couldn''t be read until the limit reset at **7 pm ET** (00:00 UTC). it''s back now.

**nothing was lost!!** all your posts, replies and accounts were safe the whole time.

the fix is already live too: those pages are now way lighter on the database, so this shouldn''t happen again.

thanks for hanging in there :3', 'published', '2026-12-17', unixepoch(), unixepoch())
ON CONFLICT (slug) DO NOTHING;

INSERT INTO posts (slug, title, summary, body, status, published_on, created_at, updated_at)
VALUES ('welcome-to-the-blog', 'welcome to the blog :3', 'a new little corner for forum updates, behind-the-scenes notes and release news.', 'hi! welcome to the little corner of the internet where we''ll be writing about [Wempo''s Forum](https://wempos-forum.com/).

expect forum updates, behind-the-scenes notes, release announcements, and occasional peeks at what we''re building. basically, if something interesting happens around the forum, there''s a good chance it''ll show up here.

you can follow along through the [RSS feed](/feed.xml), or head back to [Wempo''s Forum](https://wempos-forum.com/) to join the conversation.

thanks for stopping by. make yourself at home!', 'published', '2026-12-17', unixepoch(), unixepoch())
ON CONFLICT (slug) DO NOTHING;
