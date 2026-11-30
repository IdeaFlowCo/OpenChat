/**
 * Updates feed routes (pod vision phase 3). See services/updatesFeed.ts.
 *
 * Signed-in (JWT, direct session for writes):
 *   GET    /api/updates/readers                 the author's private readers
 *   POST   /api/updates/readers {readerId}      invite or re-invite; returns the
 *                                                private RSS URL once
 *   DELETE /api/updates/readers/:readerId       revoke
 *   PUT    /api/updates/thoughts/:id {feed}     share a Thought: 'public' |
 *                                                'private' | null
 *   GET    /api/updates/:userId?topic=          updates the viewer may read
 *
 * Public (no sign-in; RSS readers):
 *   GET /api/feeds/:userId.xml?topic=           public updates
 *   GET /api/feeds/:userId/private.xml?reader=&key= private updates while the
 *                                                reader's grant is active
 * Every refusal on /api/feeds is the same 404, so it reveals nothing.
 */
import { Router, type Request, type Response } from 'express';
import { requireAuth, requireDirectSession } from '../middleware/auth.js';
import {
  capabilityGrantActive,
  FeedError,
  inviteReader,
  listReaders,
  listUpdates,
  normalizeTopic,
  renderRss,
  revokeReader,
  setThoughtFeed,
} from '../services/updatesFeed.js';

const ID = /^[A-Za-z0-9_-]{1,128}$/;

export function publicOrigin(): string {
  return (process.env.OPENCHAT_PUBLIC_ORIGIN || 'https://chat.ideaflow.app').replace(/\/+$/, '');
}

export function publicFeedUrl(userId: string, topic?: string | null): string {
  const base = `${publicOrigin()}/api/feeds/${encodeURIComponent(userId)}.xml`;
  return topic ? `${base}?topic=${encodeURIComponent(topic)}` : base;
}

export function privateFeedUrl(userId: string, readerId: string, capability: string): string {
  const query = new URLSearchParams({ reader: readerId, key: capability });
  return `${publicOrigin()}/api/feeds/${encodeURIComponent(userId)}/private.xml?${query}`;
}

function fail(res: Response, error: unknown, label: string) {
  if (error instanceof FeedError) { res.status(error.status).json({ error: error.message }); return; }
  console.error(`${label}:`, error);
  res.status(500).json({ error: label });
}

export const updatesRouter = Router();

updatesRouter.get('/readers', requireAuth, async (req: Request, res: Response) => {
  try { res.json({ readers: await listReaders(req.user!.userId), publicFeedUrl: publicFeedUrl(req.user!.userId) }); }
  catch (error) { fail(res, error, 'Failed to list readers'); }
});

updatesRouter.post('/readers', requireAuth, requireDirectSession, async (req: Request, res: Response) => {
  const readerId = (req.body as { readerId?: unknown } | undefined)?.readerId;
  if (typeof readerId !== 'string' || !ID.test(readerId)) { res.status(400).json({ error: 'readerId is required' }); return; }
  try {
    const { capability } = await inviteReader(req.user!.userId, readerId);
    res.status(201).json({ readerId, privateFeedUrl: privateFeedUrl(req.user!.userId, readerId, capability) });
  } catch (error) { fail(res, error, 'Failed to invite reader'); }
});

updatesRouter.delete('/readers/:readerId', requireAuth, requireDirectSession, async (req: Request, res: Response) => {
  const readerId = req.params.readerId as string;
  if (!ID.test(readerId)) { res.status(400).json({ error: 'readerId is required' }); return; }
  try {
    if (!await revokeReader(req.user!.userId, readerId)) { res.status(404).json({ error: 'Reader not found' }); return; }
    res.status(204).end();
  } catch (error) { fail(res, error, 'Failed to revoke reader'); }
});

updatesRouter.put('/thoughts/:thoughtId', requireAuth, requireDirectSession, async (req: Request, res: Response) => {
  const feed = (req.body as { feed?: unknown } | undefined)?.feed;
  if (feed !== null && feed !== 'public' && feed !== 'private') {
    res.status(400).json({ error: "feed must be 'public', 'private' or null" });
    return;
  }
  try {
    if (!await setThoughtFeed(req.user!.userId, req.params.thoughtId as string, feed)) {
      res.status(404).json({ error: 'Thought not found' });
      return;
    }
    res.json({ id: req.params.thoughtId, feed });
  } catch (error) { fail(res, error, 'Failed to share thought'); }
});

updatesRouter.get('/:userId', requireAuth, async (req: Request, res: Response) => {
  const authorId = req.params.userId as string;
  if (!ID.test(authorId)) { res.status(404).json({ error: 'Not found' }); return; }
  try {
    const topic = normalizeTopic(req.query.topic);
    const { author, updates } = await listUpdates({ authorId, viewerId: req.user!.userId, topic });
    if (!author) { res.status(404).json({ error: 'Not found' }); return; }
    res.json({ author, updates, publicFeedUrl: publicFeedUrl(authorId, topic) });
  } catch (error) { fail(res, error, 'Failed to list updates'); }
});

function notFound(res: Response) {
  res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('feed not found\n');
}

function sendRss(res: Response, xml: string, isPrivate: boolean) {
  res.status(200)
    .set('Content-Type', 'application/rss+xml; charset=utf-8')
    .set('Cache-Control', isPrivate ? 'private, no-store' : 'public, max-age=60')
    .set('Referrer-Policy', 'no-referrer')
    .set('X-Robots-Tag', isPrivate ? 'noindex, nofollow' : 'noindex')
    .send(xml);
}

export const feedsRouter = Router();

feedsRouter.get('/:file', async (req: Request, res: Response) => {
  const file = req.params.file as string;
  const authorId = file.endsWith('.xml') ? file.slice(0, -4) : '';
  if (!ID.test(authorId)) { notFound(res); return; }
  try {
    const topic = normalizeTopic(req.query.topic);
    const { author, updates } = await listUpdates({ authorId, viewerId: null, topic });
    // No public updates looks exactly like no such person, so the public
    // feed cannot be used to enumerate accounts or reveal names.
    if (!author || updates.length === 0) { notFound(res); return; }
    const name = author.name?.trim() || 'OpenChat';
    sendRss(res, renderRss({
      title: `${name}${topic ? ` · ${topic}` : ''} updates`,
      link: `${publicOrigin()}/u/${encodeURIComponent(authorId)}`,
      selfUrl: publicFeedUrl(authorId, topic),
      updates,
    }), false);
  } catch (error) {
    if (error instanceof FeedError) { notFound(res); return; }
    console.error('GET /api/feeds/:file', error);
    notFound(res);
  }
});

feedsRouter.get('/:userId/private.xml', async (req: Request, res: Response) => {
  const authorId = req.params.userId as string;
  const { reader, key } = req.query;
  if (!ID.test(authorId) || typeof reader !== 'string' || !ID.test(reader)) { notFound(res); return; }
  try {
    const topic = normalizeTopic(req.query.topic);
    if (!await capabilityGrantActive(authorId, reader, key)) { notFound(res); return; }
    const { author, updates } = await listUpdates({
      authorId, viewerId: null, topic, privateAccess: true, onlyPrivate: true,
    });
    if (!author) { notFound(res); return; }
    const name = author.name?.trim() || 'OpenChat';
    sendRss(res, renderRss({
      title: `${name} · private updates`,
      link: `${publicOrigin()}/u/${encodeURIComponent(authorId)}`,
      // Never echo the capability into the document.
      selfUrl: `${publicOrigin()}/api/feeds/${encodeURIComponent(authorId)}/private.xml`,
      updates,
    }), true);
  } catch (error) {
    if (!(error instanceof FeedError)) console.error('GET /api/feeds/:userId/private.xml', error);
    notFound(res);
  }
});
