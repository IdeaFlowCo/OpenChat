/**
 * Updates feed (pod vision phase 3): follow someone's professional and
 * personal updates.
 *
 * An "update" is one of the author's own :Thought nodes that they explicitly
 * shared to a feed:
 *   - `t.feed = 'public'`  readable by anyone, including RSS readers;
 *   - `t.feed = 'private'` readable only by readers the author invited.
 * Topics are the Thought's existing `tags` (`professional`, `personal`, …);
 * they filter a feed but never change who can read it.
 *
 * Private readers are explicit grants, owner-private:
 *   (author:User)-[:FEED_READER {status, keyHash, createdAt, updatedAt}]->(reader:User)
 * An active grant lets the reader see private updates in OpenChat and, with the
 * capability URL shown once to the author, in an RSS reader. Revoking (or
 * re-inviting, which rotates the key) takes effect on the next fetch.
 * Blocks in either direction hide everything.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import neo4j from 'neo4j-driver';
import { getDriver } from '../db.js';

export const FEED_ITEM_LIMIT = 50;
export type FeedAudience = 'public' | 'private';

export type FeedUpdate = {
  id: string;
  text: string;
  tags: string[];
  feed: FeedAudience;
  sharedAt: string;
};

export type FeedReader = {
  readerId: string;
  name: string | null;
  status: 'active' | 'revoked';
  updatedAt: string;
};

export class FeedError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const TOPIC = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function normalizeTopic(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new FeedError(400, 'topic must be one word');
  const topic = raw.trim().toLowerCase().replace(/^#/, '');
  if (!TOPIC.test(topic)) throw new FeedError(400, 'topic must be one word');
  return topic;
}

export function hashCapability(capability: string): string {
  return createHash('sha256').update(capability).digest('hex');
}

export function capabilityMatches(capability: unknown, keyHash: unknown): boolean {
  if (typeof capability !== 'string' || capability.length < 32 || capability.length > 128) return false;
  if (typeof keyHash !== 'string' || keyHash.length !== 64) return false;
  return timingSafeEqual(Buffer.from(hashCapability(capability)), Buffer.from(keyHash));
}

function plain(value: unknown): unknown {
  if (value && typeof value === 'object' && 'toString' in value && 'year' in (value as object)) {
    return String(value);
  }
  return value;
}

function toUpdate(raw: Record<string, unknown>): FeedUpdate {
  return {
    id: String(raw.id),
    text: String(raw.text ?? ''),
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    feed: raw.feed === 'private' ? 'private' : 'public',
    sharedAt: String(plain(raw.feedSharedAt) ?? plain(raw.createdAt) ?? ''),
  };
}

async function run<T>(fn: (session: ReturnType<ReturnType<typeof getDriver>['session']>) => Promise<T>): Promise<T> {
  const session = getDriver().session();
  try { return await fn(session); } finally { await session.close(); }
}

/** Share (or unshare with `null`) one of the author's own Thoughts. False if not theirs. */
export async function setThoughtFeed(authorId: string, thoughtId: string, feed: FeedAudience | null): Promise<boolean> {
  return run(async session => {
    const result = await session.executeWrite(tx => tx.run(
      `MATCH (:User {id: $authorId})-[:HAS_THOUGHT]->(t:Thought {id: $thoughtId})
       SET t.feedSharedAt = CASE WHEN $feed IS NULL THEN null
                                 WHEN t.feed IS NULL THEN datetime($now)
                                 ELSE t.feedSharedAt END,
           t.feed = $feed
       RETURN t.id AS id`,
      { authorId, thoughtId, feed, now: new Date().toISOString() },
    ));
    return result.records.length > 0;
  });
}

/**
 * Updates `viewerId` may see from `authorId`. `viewerId = null` is an anonymous
 * public reader; `privateAccess` lets the capability path read private items
 * without a signed-in viewer (the grant was already checked).
 */
export async function listUpdates(input: {
  authorId: string;
  viewerId: string | null;
  topic: string | null;
  privateAccess?: boolean;
  onlyPrivate?: boolean;
}): Promise<{ author: { id: string; name: string | null } | null; updates: FeedUpdate[] }> {
  return run(async session => {
    const result = await session.run(
      `MATCH (author:User {id: $authorId})
       OPTIONAL MATCH (viewer:User {id: $viewerId})
       WITH author, viewer,
            viewer IS NOT NULL AND (EXISTS { (author)-[:BLOCKED]-(viewer) }) AS blocked,
            (viewer IS NOT NULL AND viewer.id = author.id) AS self,
            ($privateAccess OR (viewer IS NOT NULL AND EXISTS {
              MATCH (author)-[g:FEED_READER]->(viewer) WHERE g.status = 'active'
            })) AS reader
       OPTIONAL MATCH (author)-[:HAS_THOUGHT]->(t:Thought)
       WHERE NOT blocked AND t.feed IS NOT NULL
         AND ((t.feed = 'public' AND NOT $onlyPrivate) OR (t.feed = 'private' AND (self OR reader)))
         AND ($topic IS NULL OR $topic IN [tag IN coalesce(t.tags, []) | toLower(tag)])
       WITH author, blocked, t ORDER BY coalesce(t.feedSharedAt, t.createdAt) DESC
       WITH author, blocked, collect(t { .id, .text, .feed, .feedSharedAt, .createdAt, tags: coalesce(t.tags, []) })[0..$limit] AS updates
       // A block in either direction makes the author look absent.
       RETURN CASE WHEN blocked THEN null ELSE author { .id, .name } END AS author, updates`,
      {
        authorId: input.authorId,
        viewerId: input.viewerId ?? '',
        topic: input.topic,
        privateAccess: input.privateAccess === true,
        onlyPrivate: input.onlyPrivate === true,
        limit: neo4j.int(FEED_ITEM_LIMIT),
      },
    );
    const record = result.records[0];
    if (!record) return { author: null, updates: [] };
    const author = record.get('author') as { id: string; name?: string | null } | null;
    if (!author) return { author: null, updates: [] };
    return {
      author: { id: author.id, name: author.name ?? null },
      updates: (record.get('updates') as Record<string, unknown>[]).map(toUpdate),
    };
  });
}

/** Invite (or re-invite with a fresh key) a reader. Returns the capability once. */
export async function inviteReader(authorId: string, readerId: string): Promise<{ capability: string }> {
  if (authorId === readerId) throw new FeedError(400, 'You can always read your own updates');
  const capability = randomBytes(32).toString('hex');
  const created = await run(session => session.executeWrite(tx => tx.run(
    `MATCH (author:User {id: $authorId}), (reader:User {id: $readerId})
     WHERE NOT EXISTS { (author)-[:BLOCKED]-(reader) }
     MERGE (author)-[g:FEED_READER]->(reader)
     ON CREATE SET g.createdAt = datetime($now)
     SET g.status = 'active', g.keyHash = $keyHash, g.updatedAt = datetime($now)
     RETURN reader.id AS id`,
    { authorId, readerId, keyHash: hashCapability(capability), now: new Date().toISOString() },
  )));
  if (created.records.length === 0) throw new FeedError(404, 'Person not found');
  return { capability };
}

/** Revoke a reader: their next fetch, in OpenChat or RSS, sees no private updates. */
export async function revokeReader(authorId: string, readerId: string): Promise<boolean> {
  const result = await run(session => session.executeWrite(tx => tx.run(
    `MATCH (:User {id: $authorId})-[g:FEED_READER]->(:User {id: $readerId})
     SET g.status = 'revoked', g.keyHash = null, g.updatedAt = datetime($now)
     RETURN count(g) AS n`,
    { authorId, readerId, now: new Date().toISOString() },
  )));
  return (result.records[0]?.get('n') as { toNumber(): number }).toNumber() > 0;
}

export async function listReaders(authorId: string): Promise<FeedReader[]> {
  const result = await run(session => session.run(
    `MATCH (:User {id: $authorId})-[g:FEED_READER]->(reader:User)
     RETURN reader.id AS readerId, reader.name AS name, g.status AS status, toString(g.updatedAt) AS updatedAt
     ORDER BY g.updatedAt DESC`,
    { authorId },
  ));
  return result.records.map(r => ({
    readerId: r.get('readerId') as string,
    name: (r.get('name') as string | null) ?? null,
    status: r.get('status') === 'active' ? 'active' : 'revoked',
    updatedAt: r.get('updatedAt') as string,
  }));
}

/** Whether `capability` currently unlocks `readerId`'s private RSS from `authorId`. */
export async function capabilityGrantActive(authorId: string, readerId: string, capability: unknown): Promise<boolean> {
  const result = await run(session => session.run(
    `MATCH (author:User {id: $authorId})-[g:FEED_READER {status: 'active'}]->(reader:User {id: $readerId})
     WHERE NOT EXISTS { (author)-[:BLOCKED]-(reader) }
     RETURN g.keyHash AS keyHash`,
    { authorId, readerId },
  ));
  return capabilityMatches(capability, result.records[0]?.get('keyHash'));
}

// XML 1.0 forbids C0 controls other than tab, newline and carriage return.
function stripXmlControls(text: string): string {
  return [...text].filter(ch => {
    const code = ch.charCodeAt(0);
    return code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
  }).join('');
}

function xmlEscape(text: string): string {
  return stripXmlControls(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function itemTitle(text: string): string {
  const first = text.split('\n').find(line => line.trim())?.trim() ?? 'Update';
  return first.length > 80 ? `${first.slice(0, 80)}…` : first;
}

/** RSS 2.0. `selfUrl` must never contain a capability. */
export function renderRss(input: { title: string; link: string; selfUrl: string; updates: FeedUpdate[] }): string {
  const items = input.updates.map(update => [
    '<item>',
    `<title>${xmlEscape(itemTitle(update.text))}</title>`,
    `<description>${xmlEscape(update.text)}</description>`,
    `<guid isPermaLink="false">openchat:thought:${xmlEscape(update.id)}</guid>`,
    update.sharedAt && Number.isFinite(Date.parse(update.sharedAt))
      ? `<pubDate>${new Date(update.sharedAt).toUTCString()}</pubDate>` : '',
    ...update.tags.map(tag => `<category>${xmlEscape(tag)}</category>`),
    '</item>',
  ].filter(Boolean).join('\n'));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '<channel>',
    `<title>${xmlEscape(input.title)}</title>`,
    `<link>${xmlEscape(input.link)}</link>`,
    `<atom:link href="${xmlEscape(input.selfUrl)}" rel="self" type="application/rss+xml"/>`,
    `<description>${xmlEscape(input.title)}</description>`,
    ...items,
    '</channel>',
    '</rss>',
    '',
  ].join('\n');
}
