# Updates feed

Follow someone's professional and personal updates, in OpenChat or in any RSS
reader. Personal and professional are **topics**, not visibility settings: the
author decides who can read an update; the reader decides which topics to
follow.

## Publishing

An update is one of your own Stream entries (a `:Thought`) that you explicitly
share to your updates feed:

| Updates feed | Who can read it |
|---|---|
| Not shared (default) | Only you, as before |
| Public updates | Anyone, including RSS readers without an account |
| Private readers | Only people you invited |

The entry's tags (`professional`, `personal`, …) are its topics. Unsharing an
entry removes it from every feed. Publishing never sends a message or a
notification.

## Private readers

On someone's **Contact info**, **Let [name] read your private updates**
creates an owner-private grant `(you)-[:FEED_READER]->(them)`. They then see
your private updates in OpenChat, and you get a private RSS link for them,
shown once (only its SHA-256 is stored). **Stop [name] reading your private
updates** revokes the grant: their next fetch, in OpenChat or RSS, shows no
private updates. Inviting again issues a new link; the old one stays dead.
Blocks in either direction hide everything.

## API

Signed in (writes need a direct session, not an embedded one):

- `PUT /api/updates/thoughts/:thoughtId` `{ feed: 'public' | 'private' | null }`
- `GET /api/updates/:userId[?topic=]` returns the updates the viewer may read
- `GET /api/updates/readers`, `POST /api/updates/readers { readerId }` (returns
  `privateFeedUrl` once), `DELETE /api/updates/readers/:readerId`

Public RSS 2.0 (under `/api` because the production proxy forwards `/api/*`):

- `GET /api/feeds/:userId.xml[?topic=]`
- `GET /api/feeds/:userId/private.xml?reader=<userId>&key=<capability>`

Every refused feed request is the same 404, and so is a public feed (or a
topic) with nothing shared yet, so a feed cannot be used to discover accounts
or names; some RSS readers may pause polling until the first update. Feeds
never echo a capability. A block in either direction makes the author look
absent (404) in OpenChat too.
Set `OPENCHAT_PUBLIC_ORIGIN` to change the origin used in feed links (default
`https://chat.ideaflow.app`).

## Export

**Account export** (`GET /api/auth/export`) includes each Stream entry's
`feed`, `feedSharedAt` and `tags`, and `updatesFeed.readers`: the readers you
invited with their status. It never includes reader keys or key hashes, so a
private RSS link never outlives the server that issued it: after a move,
invite readers again for new links. Readers are listed whatever the export
`range`; Stream entries (and so their feed flags) follow the range, so use
`all_time` to capture all sharing state.

## Not yet

WebSub push, ActivityPub federation, and reader-side topic subscriptions or
digests.
