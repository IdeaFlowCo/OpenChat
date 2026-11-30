import type {ManagedTransaction} from 'neo4j-driver';
import {acquireContextAclLocks,checkContextWriteAccess} from '../services/contextAccess.js';
import {assertAnnouncementThoughtMutation,assertAnnouncementTargetWrite} from '../services/announcementThoughtAccess.js';
import { publishConversationEvent } from '../services/conversationEvents.js';
import { pinThoughtWithReview } from '../services/pinThoughtWithReview.js';
import { ContextLaneError } from '../services/contextLane.js';
/**
 * Thoughts Stream API — personal notes feed (OpenChat-zi1)
 *
 * :Thought { id, userId, text, kind, status, createdAt, updatedAt }
 * kind:   'fact' | 'decision' | 'commitment' | 'reminder' | 'observation'
 * status: 'none' | 'open' | 'closed'
 *
 * All routes require auth. Users only modify their own Thoughts. The
 * conversation-scoped read also exposes inline/reply-tag Thoughts to every current
 * participant of the source conversation, matching the source message's
 * visibility.
 */

import { Router, Request, Response } from 'express';
import { nanoid } from 'nanoid';
import neo4j from 'neo4j-driver';
import { getDriver } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { decodeCursor, ownIdentity, searchVision, takeVisionSearchBudget } from '../services/visionBridge.js';
import { extractTagsFromMessage } from '../services/extractThoughtsFromMessage.js';
import { COLLAPSED_REL, readableStreamExpr, streamAliasExpr, collapsedExpr, streamSearchPredicate, streamTagQuery } from '../services/streamSearch.js';

const router = Router();

const VALID_KINDS = new Set(['fact', 'decision', 'commitment', 'reminder', 'observation']);
const VALID_STATUSES = new Set(['none', 'open', 'closed']);
const MAX_TEXT_LENGTH = 4000;
const MAX_TAG_SUGGESTIONS = 12;

// Helper to convert Neo4j types to plain JS values
function toJS(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object' && 'toNumber' in (value as object)) {
    return (value as { toNumber: () => number }).toNumber();
  }
  if (
    typeof value === 'object' &&
    'toString' in (value as object) &&
    'year' in (value as object)
  ) {
    return (value as { toString: () => string }).toString();
  }
  if (Array.isArray(value)) return value.map(toJS);
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as object)) {
      result[k] = toJS(v);
    }
    return result;
  }
  return value;
}

/**
 * Legacy dedupe (OpenChat-kb7f): before the write-side fix, a message with N
 * hashtags fanned out into N :Thought nodes sharing the same source message
 * and full message text. Merge any such rows into one — union their tags,
 * keep the earliest row's id/kind/createdAt — so old duplicates render once.
 * Rows without a sourceMessageId (or with no duplicates) pass through
 * untouched. Rows are expected newest-first, so for a given key the
 * earliest duplicate is the LAST one encountered.
 */
export function mergeDuplicateThoughtsFromSameMessage(
  thoughts: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const indexByKey = new Map<string, number>();
  const merged: Array<Record<string, unknown>> = [];

  for (const thought of thoughts) {
    const sourceMessageId = thought.sourceMessageId as string | null | undefined;
    const key = thought.captureMethod === 'message-status' ? `message-status:${thought.id as string}` : sourceMessageId ? `${sourceMessageId}::${thought.text as string}` : null;
    if (!key) {
      merged.push(thought);
      continue;
    }

    const idx = indexByKey.get(key);
    if (idx === undefined) {
      indexByKey.set(key, merged.length);
      merged.push({ ...thought, tags: [...((thought.tags as string[]) ?? [])] });
      continue;
    }

    const canonical = merged[idx] as Record<string, unknown> & { tags: string[] };
    for (const tag of (thought.tags as string[]) ?? []) {
      if (!canonical.tags.includes(tag)) canonical.tags.push(tag);
    }
    merged[idx] = {
      ...canonical,
      id: thought.id,
      kind: thought.kind,
      createdAt: thought.createdAt,
      updatedAt: thought.updatedAt,
      // Collapse is keyed by the id the client renders, which is now this row's.
      ...(thought.collapsed !== undefined ? { collapsed: thought.collapsed } : {}),
    };
  }

  return merged;
}

/**
 * GET /api/thoughts/tags/suggestions?conversationId=<id>&q=<prefix>&limit=8
 *
 * Composer hashtag suggestions combine two deliberately bounded sources:
 *   - the caller's own previously-used tags (across all of their Thoughts)
 *   - inline/reply-tag captures from other current participants' chat messages
 *
 * Without conversationId, shared tags span only the caller’s current chats.
 * Private captures by other users never contribute, even if they have tags.
 * A supplied conversationId requires membership before any suggestions return.
 */
router.get('/tags/suggestions', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const conversationId = typeof req.query.conversationId === 'string'
    ? req.query.conversationId.trim()
    : '';
  const rawPrefix = typeof req.query.q === 'string' ? req.query.q.trim().replace(/^#/, '') : '';
  const prefix = rawPrefix.toLowerCase();
  const limit = Math.min(
    Math.max(parseInt(String(req.query.limit || '8'), 10) || 8, 1),
    MAX_TAG_SUGGESTIONS,
  );

  if (!/^[\p{L}\p{N}_-]*$/u.test(prefix)) {
    res.status(400).json({ error: 'q must contain hashtag characters only' });
    return;
  }

  const session = getDriver().session();
  try {
    const partCheck = conversationId ? await session.run(
      `MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId}) RETURN c.id`,
      { userId, conversationId },
    ) : null;
    if (partCheck && partCheck.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const result = await session.run(
      `
      MATCH (caller:User {id: $userId})
      CALL {
        WITH caller
        MATCH (caller)-[:HAS_THOUGHT]->(t:Thought)
        WHERE t.lane IS NULL OR t.lane <> 'context'
        UNWIND coalesce(t.tags, []) AS rawTag
        WITH toLower(rawTag) AS tag, t
        WHERE tag STARTS WITH $prefix AND tag <> ''
        RETURN tag, count(*) AS ownCount, max(t.createdAt) AS ownLastUsedAt,
               0 AS chatCount, null AS chatLastUsedAt

        UNION ALL

        WITH caller
        MATCH (caller)-[:PARTICIPATES_IN]->(conversation:Conversation)
        WHERE $conversationId = '' OR conversation.id = $conversationId
        MATCH (author:User)-[:PARTICIPATES_IN]->(conversation)
        WHERE author.id <> caller.id
        MATCH (author)-[:HAS_THOUGHT]->(t:Thought)-[:FROM_MESSAGE]->(m:Message)
        WHERE (t.lane IS NULL OR t.lane <> 'context') AND m.conversationId = conversation.id
          AND m.deletedAt IS NULL AND t.captureMethod IN ['inline-tag', 'reply-tag']
        UNWIND coalesce(t.tags, []) AS rawTag
        WITH toLower(rawTag) AS tag, t
        WHERE tag STARTS WITH $prefix AND tag <> ''
        RETURN tag, 0 AS ownCount, null AS ownLastUsedAt,
               count(*) AS chatCount, max(t.createdAt) AS chatLastUsedAt
      }
      WITH tag,
           sum(ownCount) AS ownCount,
           sum(chatCount) AS chatCount,
           max(ownLastUsedAt) AS ownLastUsedAt,
           max(chatLastUsedAt) AS chatLastUsedAt
      WITH tag, ownCount, chatCount,
           CASE
             WHEN ownLastUsedAt IS NULL THEN chatLastUsedAt
             WHEN chatLastUsedAt IS NULL THEN ownLastUsedAt
             WHEN ownLastUsedAt >= chatLastUsedAt THEN ownLastUsedAt
             ELSE chatLastUsedAt
           END AS lastUsedAt
      RETURN {
        tag: tag,
        source: CASE
          WHEN ownCount > 0 AND chatCount > 0 THEN 'both'
          WHEN ownCount > 0 THEN 'mine'
          ELSE 'chat'
        END,
        ownCount: ownCount,
        chatCount: chatCount,
        lastUsedAt: lastUsedAt
      } AS suggestion
      ORDER BY (ownCount + chatCount) DESC, lastUsedAt DESC, tag ASC
      LIMIT $limit
      `,
      { userId, conversationId, prefix, limit: neo4j.int(limit) },
    );

    res.json(result.records.map((record) => toJS(record.get('suggestion'))));
  } catch (err) {
    console.error('GET /api/thoughts/tags/suggestions error:', err);
    res.status(500).json({ error: 'Failed to fetch tag suggestions' });
  } finally {
    await session.close();
  }
});

/**
 * GET /api/thoughts?limit=50&before=<ISO createdAt>
 * List the current user's thoughts, newest first.
 */
/**
 * GET /api/thoughts/vision-search?q=&chip=openchat|all&cursor= (OpenChat-3kr.9)
 * The signed-in owner's own Vision notes, read through the hub's read bridge as
 * that owner's Ideaflow identity (never a client-chosen identity). Vision
 * problems answer 200 {status:'unavailable', code} so the client falls back to
 * local Stream search. Direct human sessions only.
 */
router.get('/vision-search', requireAuth, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.user?.embedded) { res.status(403).json({ error: 'Sign in to OpenChat directly to search Vision' }); return; }
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const chip = req.query.chip === undefined ? 'openchat' : req.query.chip;
  const cursor = decodeCursor(typeof req.query.cursor === 'string' ? req.query.cursor : undefined);
  if (!q || q.length > 200 || (chip !== 'openchat' && chip !== 'all') || cursor === 'invalid' || (req.query.cursor !== undefined && typeof req.query.cursor !== 'string')) {
    res.status(400).json({ error: 'Invalid Vision search' }); return;
  }
  if (!takeVisionSearchBudget(req.user!.userId)) { res.status(429).json({ error: 'Please wait a moment and search again.' }); return; }
  try {
    const identity = await ownIdentity(req.user!.userId);
    if (!identity) { res.json({ status: 'unavailable', code: 'account_link_required', reason: 'Sign in with Ideaflow ID to search Vision' }); return; }
    res.json(await searchVision(req.user!.userId, identity, q, chip, cursor));
  } catch {
    res.json({ status: 'unavailable', code: 'source_unavailable', reason: 'Vision search is unavailable' });
  }
});

router.get('/', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const limit = Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 200);
  const before = typeof req.query.before === 'string' ? req.query.before : null;
  // Search (?q=) — matches Thought text OR any of its tags (case-insensitive).
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : null;
  const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId.trim() : null;

  const conds: string[] = ['(t.lane IS NULL OR t.lane <>\'context\')'];
  if (before) conds.push('t.createdAt < datetime($before)');
  if (q)
    conds.push(
      streamSearchPredicate()
    );
  if (conversationId)
    conds.push(
      '(t.scopeConversationId = $conversationId OR EXISTS { MATCH (t)-[:FROM_MESSAGE]->(:Message {conversationId: $conversationId}) } OR EXISTS { MATCH (t)-[:PINNED_IN]->(:Conversation {id: $conversationId}) })'
    );
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  const session = getDriver().session();
  try {
    const result = await session.run(
      `
      MATCH (u:User {id: $userId})-[:HAS_THOUGHT]->(t:Thought)
      ${where}
      // Provenance: which chat a tag-extracted thought came from, so the
      // Thoughts UI can label "from <chat>" + filter per-conversation.
      OPTIONAL MATCH (t)-[:FROM_MESSAGE]->(m:Message)
      OPTIONAL MATCH (conv:Conversation { id: m.conversationId })
      RETURN t {
        .id, .text, .kind, .status, .createdAt, .updatedAt, .captureMethod,
        tags: coalesce(t.tags, []),
        hasSourceMessage: m IS NOT NULL,
        sourceMessageId: CASE WHEN EXISTS { MATCH (u)-[:PARTICIPATES_IN]->(:Conversation {id: m.conversationId}) } THEN m.id ELSE null END,
        sourceConversationId: CASE WHEN EXISTS { MATCH (u)-[:PARTICIPATES_IN]->(:Conversation {id: m.conversationId}) } THEN m.conversationId ELSE null END,
        sourceConversationName: CASE WHEN EXISTS { MATCH (u)-[:PARTICIPATES_IN]->(conv) } THEN conv.name ELSE null END,
        scopeConversationId: t.scopeConversationId,
        // Updates feed sharing (owner-only list): 'public' | 'private' | null.
        feed: t.feed,
        collapsed: ${collapsedExpr()}
      } AS thought
      ORDER BY t.createdAt DESC
      LIMIT $limit
      `,
      // Neo4j's LIMIT clause requires a true integer; JS Number(50) gets
      // serialized as 50.0 and Neo4j rejects it. Wrap via neo4j.int().
      // Same pattern as server/src/routes/chat.ts:796.
      { userId, before: before ?? undefined, q: q ?? undefined, tagQ: q ? streamTagQuery(q) : undefined, conversationId: conversationId ?? undefined, limit: neo4j.int(limit) }
    );

    const thoughts = mergeDuplicateThoughtsFromSameMessage(
      result.records.map((r) => toJS(r.get('thought')) as Record<string, unknown>)
    );
    res.json(thoughts);
  } catch (err) {
    console.error('GET /api/thoughts error:', err);
    res.status(500).json({ error: 'Failed to fetch thoughts' });
  } finally {
    await session.close();
  }
});

/**
 * GET /api/thoughts/conversation/:conversationId
 * Chat-scoped Thoughts view (OpenChat-7nu follow-up / thoughts-design.md
 * "time-shifted contextual surfacing"). Requires the caller to be a
 * participant. Returns:
 *   pinned:   thoughts pinned to this conversation by ANY participant
 *             (pinning = sharing with the conversation, Plan B semantics)
 *   fromChat: the caller's private captures and scopeConversationId entries,
 *             plus inline/reply-tag thoughts from this conversation
 */
router.get('/conversation/:conversationId', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { conversationId } = req.params;
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : null;

  const session = getDriver().session();
  try {
    const partCheck = await session.run(
      `MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId}) RETURN c.id`,
      { userId, conversationId }
    );
    if (partCheck.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const pinnedConds = ["(t.lane IS NULL OR t.lane <> 'context')"];
    if (q) {
      pinnedConds.push(
        streamSearchPredicate()
      );
    }
    const pinnedWhere = pinnedConds.length ? `WHERE ${pinnedConds.join(' AND ')}` : '';

    const pinnedResult = await session.run(
      `
      MATCH (t:Thought)-[p:PINNED_IN]->(c:Conversation {id: $conversationId})
      ${pinnedWhere}
      OPTIONAL MATCH (author:User {id: t.userId})
      OPTIONAL MATCH (t)-[:FROM_MESSAGE]->(m:Message)
      RETURN t {
        .id, .text, .kind, .status, .createdAt, .updatedAt, .captureMethod,
        tags: coalesce(t.tags, []),
        authorId: t.userId,
        authorName: author.name,
        hasSourceMessage: m IS NOT NULL,
        sourceMessageId: CASE WHEN EXISTS { MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(:Conversation {id: m.conversationId}) } THEN m.id ELSE null END,
        sourceConversationId: CASE WHEN EXISTS { MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(:Conversation {id: m.conversationId}) } THEN m.conversationId ELSE null END,
        pinnedBy: p.pinnedBy,
        pinnedAt: p.pinnedAt,
        // Share state is the author's own setting; never shown to others.
        feed: CASE WHEN t.userId = $userId THEN t.feed ELSE null END,
        pinned: true,
        collapsed: ${collapsedExpr()}
      } AS thought
      ORDER BY p.pinnedAt DESC
      LIMIT 100
      `,
      { userId, conversationId, q: q ?? undefined, tagQ: q ? streamTagQuery(q) : undefined }
    );

    const fromChatConds = [
      "(t.lane IS NULL OR t.lane <> 'context')",
      `(t.userId = $userId
             OR t.captureMethod IN ['inline-tag', 'reply-tag'])`,
      `NOT (t)-[:PINNED_IN]->(:Conversation {id: $conversationId})`,
    ];
    if (q) {
      fromChatConds.push(
        streamSearchPredicate()
      );
    }
    const fromChatWhere = fromChatConds.length ? `WHERE ${fromChatConds.join(' AND ')}` : '';

    const fromChatResult = await session.run(
      `
      CALL {
        MATCH (m:Message {conversationId: $conversationId})<-[:FROM_MESSAGE]-(t:Thought)
        RETURN t, m
        UNION
        MATCH (:User {id: $userId})-[:HAS_THOUGHT]->(t:Thought)
        WHERE t.scopeConversationId = $conversationId
        OPTIONAL MATCH (t)-[:FROM_MESSAGE]->(m:Message)
        RETURN t, m
      }
      WITH t, m
      ${fromChatWhere}
      OPTIONAL MATCH (author:User {id: t.userId})
      RETURN t {
        .id, .text, .kind, .status, .createdAt, .updatedAt, .captureMethod,
        tags: coalesce(t.tags, []),
        hasSourceMessage: m IS NOT NULL,
        sourceMessageId: CASE WHEN EXISTS { MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(:Conversation {id: m.conversationId}) } THEN m.id ELSE null END,
        sourceConversationId: CASE WHEN EXISTS { MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(:Conversation {id: m.conversationId}) } THEN m.conversationId ELSE null END,
        authorId: t.userId,
        authorName: author.name,
        feed: CASE WHEN t.userId = $userId THEN t.feed ELSE null END,
        pinned: false,
        collapsed: ${collapsedExpr()}
      } AS thought
      ORDER BY t.createdAt DESC
      LIMIT 100
      `,
      { userId, conversationId, q: q ?? undefined, tagQ: q ? streamTagQuery(q) : undefined }
    );

    res.json({
      pinned: pinnedResult.records.map((r) => toJS(r.get('thought'))),
      fromChat: mergeDuplicateThoughtsFromSameMessage(
        fromChatResult.records.map((r) => toJS(r.get('thought')) as Record<string, unknown>)
      ),
    });
  } catch (err) {
    console.error('GET /api/thoughts/conversation error:', err);
    res.status(500).json({ error: 'Failed to fetch conversation thoughts' });
  } finally {
    await session.close();
  }
});

/** Exact source context; missing, deleted and inaccessible sources share one response. */
router.get('/:id/context', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  try {
    const result = await session.run(`
      MATCH (viewer:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)
      MATCH (t:Thought {id: $id})-[:FROM_MESSAGE]->(m:Message {conversationId: c.id})
      WHERE m.deletedAt IS NULL AND (t.lane IS NULL OR t.lane <> 'context')
        AND (t.userId = $userId OR t.captureMethod IN ['inline-tag', 'reply-tag']
             OR EXISTS { MATCH (t)-[:PINNED_IN]->(pc:Conversation)<-[:PARTICIPATES_IN]-(viewer) })
      OPTIONAL MATCH (sender:User {id: m.senderId})
      RETURN c { .id, .name, .type } AS conversation,
        m { .id, .content, .createdAt, senderName: sender.name } AS message
    `, { userId: req.user!.userId, id: req.params.id });
    if (!result.records.length) { res.status(404).json({ error: 'Original message unavailable' }); return; }
    const conversation = toJS(result.records[0].get('conversation')) as Record<string, unknown>;
    const message = toJS(result.records[0].get('message')) as Record<string, unknown>;
    const neighbors = await session.run(`
      MATCH (viewer:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
      MATCH (source:Message {id: $messageId, conversationId: c.id})
      WHERE source.deletedAt IS NULL
      CALL {
        WITH c, source
        MATCH (m:Message {conversationId: c.id}) WHERE m.deletedAt IS NULL AND (m.createdAt < source.createdAt OR (m.createdAt = source.createdAt AND m.id < source.id))
        WITH m ORDER BY m.createdAt DESC, m.id DESC LIMIT 5 RETURN collect(m) AS before
      }
      CALL {
        WITH c, source
        MATCH (m:Message {conversationId: c.id}) WHERE m.deletedAt IS NULL AND (m.createdAt > source.createdAt OR (m.createdAt = source.createdAt AND m.id > source.id))
        WITH m ORDER BY m.createdAt ASC, m.id ASC LIMIT 5 RETURN collect(m) AS after
      }
      UNWIND reverse(before) + [source] + after AS m
      OPTIONAL MATCH (sender:User {id: m.senderId})
      RETURN m { .id, .content, .createdAt, senderName: sender.name } AS message
      ORDER BY m.createdAt ASC, m.id ASC
    `, { userId: req.user!.userId, conversationId: conversation.id, messageId: message.id });
    if (!neighbors.records.length) { res.status(404).json({ error: 'Original message unavailable' }); return; }
    res.json({ conversation, messageId: message.id, messages: neighbors.records.map(r => toJS(r.get('message'))) });
  } catch (err) {
    console.error('Stream context error:', err);
    res.status(500).json({ error: 'Could not load original message' });
  } finally { await session.close(); }
});

/**
 * Sharing must reject text changed since the owner's review, even on a retry.
 * The pin API and audience contract live in docs/conversation-content.md.
 */
router.post('/:id/pin', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { id } = req.params;
  const { conversationId, expectedText } = req.body ?? {};

  if (!conversationId || typeof conversationId !== 'string') {
    res.status(400).json({ error: 'conversationId is required' });
    return;
  }

  if (typeof expectedText !== 'string' || expectedText.length > 20000) { res.status(400).json({ error: 'expectedText must be a string of at most 20000 characters' }); return; }

  const session = getDriver().session();
  try {
    const now = new Date().toISOString();
    const result = await pinThoughtWithReview(session, userId, String(id), conversationId, now, expectedText);

    if (result.records.length === 0) {
      res.status(404).json({ error: 'Thought or conversation not found (or not yours)' });
      return;
    }

    const thought = toJS(result.records[0].get('thought')) as Record<string, unknown>;

    const io = req.app.get('io');
    if (io) {
      await publishConversationEvent(io, conversationId, 'thought:pinned', {
        conversationId,
        thought: { ...thought,
          // Sharing a thought does not grant access to its source conversation.
          sourceMessageId: thought.sourceConversationId === conversationId ? thought.sourceMessageId : null,
          sourceConversationId: thought.sourceConversationId === conversationId ? conversationId : null,
          pinned: true, pinnedBy: userId, pinnedAt: now, authorId: userId },
      });
    }

    res.json({ ...thought, pinned: true });
  } catch (err) {
    if (err instanceof ContextLaneError) { res.status(err.statusCode).json({ error: err.message }); return; }
    console.error('POST /api/thoughts/:id/pin error:', err);
    res.status(500).json({ error: 'Failed to pin thought' });
  } finally {
    await session.close();
  }
});

/**
 * DELETE /api/thoughts/:id/pin/:conversationId
 * Unpins. Allowed for the thought's owner or whoever pinned it.
 */
router.delete('/:id/pin/:conversationId', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { id, conversationId } = req.params;

  const session = getDriver().session();
  try {
    const result = await session.executeWrite(async tx => {
      await acquireContextAclLocks(tx,{userIds:[userId],conversationId:String(conversationId)});
      await assertAnnouncementTargetWrite(tx,userId,String(conversationId));
      return tx.run(
      `
      MATCH (t:Thought {id: $id})-[p:PINNED_IN]->(c:Conversation {id: $conversationId})
      WHERE (t.userId = $userId OR p.pinnedBy = $userId) AND (t.lane IS NULL OR t.lane <> 'context')
      DELETE p
      RETURN count(p) AS removed
      `,
      { userId, id, conversationId }
    );
    });

    const removed = toJS(result.records[0]?.get('removed')) as number;
    if (!removed) {
      res.status(404).json({ error: 'Pin not found or not yours to remove' });
      return;
    }

    const io = req.app.get('io');
    if (io) {
      await publishConversationEvent(io, String(conversationId), 'thought:unpinned', { conversationId, thoughtId: id });
    }

    res.status(204).send();
  } catch (err) {
    if (err instanceof ContextLaneError) { res.status(err.statusCode).json({error:err.message}); return; }
    console.error('DELETE /api/thoughts/:id/pin error:', err);
    res.status(500).json({ error: 'Failed to unpin thought' });
  } finally {
    await session.close();
  }
});

/**
 * POST /api/thoughts
 * Creates a new Thought for the current user.
 *
 * sourceMessageId (save-to-thoughts from a chat message): links the thought
 * back to the message via :FROM_MESSAGE for provenance, after verifying the
 * caller participates in that message's conversation.
 * pinToConversationId: additionally pins the new thought to that conversation
 * in the same call ("Save & pin" — the unified affordance).
 * scopeConversationId: associates an entry with a chat after checking current
 * membership; association alone neither pins nor shares the entry.
 */
router.post('/', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const {
    text,
    kind = 'observation',
    status = 'none',
    sourceMessageId,
    pinToConversationId,
    scopeConversationId,
  } = req.body ?? {};

  if (!text || typeof text !== 'string' || !text.trim()) {
    res.status(400).json({ error: 'text is required and must be non-empty' });
    return;
  }
  if (text.length > MAX_TEXT_LENGTH) {
    res.status(400).json({ error: `text must be ≤ ${MAX_TEXT_LENGTH} characters` });
    return;
  }
  if (!VALID_KINDS.has(kind)) {
    res.status(400).json({ error: `kind must be one of: ${[...VALID_KINDS].join(', ')}` });
    return;
  }
  if (!VALID_STATUSES.has(status)) {
    res.status(400).json({ error: `status must be one of: ${[...VALID_STATUSES].join(', ')}` });
    return;
  }

  if (sourceMessageId !== undefined && typeof sourceMessageId !== 'string') {
    res.status(400).json({ error: 'sourceMessageId must be a string' });
    return;
  }
  if (pinToConversationId !== undefined && typeof pinToConversationId !== 'string') {
    res.status(400).json({ error: 'pinToConversationId must be a string' });
    return;
  }

  if (scopeConversationId !== undefined && (typeof scopeConversationId !== 'string' || !scopeConversationId.trim())) {
    res.status(400).json({ error: 'scopeConversationId must be a non-empty string' });
    return;
  }
  const session = getDriver().session();
  try {
    const now = new Date().toISOString();
    const id = nanoid();
    if (scopeConversationId) {
      const access = await session.run(
        'MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $scopeConversationId}) RETURN c.id',
        { userId, scopeConversationId },
      );
      if (!access.records.length) { res.status(404).json({ error: 'Conversation not found' }); return; }
    }

    // Provenance: verify the source message is in a conversation the caller
    // participates in (otherwise you could link thoughts to strangers'
    // messages / probe message ids).
    if (sourceMessageId) {
      const msgCheck = await session.run(
        `
        MATCH (m:Message {id: $sourceMessageId})
        MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: m.conversationId})
        RETURN m.conversationId AS convId
        `,
        { userId, sourceMessageId }
      );
      if (msgCheck.records.length === 0) {
        res.status(404).json({ error: 'Source message not found' });
        return;
      }
      if (pinToConversationId && msgCheck.records[0].get('convId') !== pinToConversationId) {
        res.status(400).json({ error: 'pinToConversationId must match the source message conversation' });
        return;
      }
    } else if (pinToConversationId) {
      const partCheck = await session.run(
        `MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $pinToConversationId}) RETURN c.id`,
        { userId, pinToConversationId }
      );
      if (partCheck.records.length === 0) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }
    }

    const persist = (tx: Pick<ManagedTransaction,'run'>) => tx.run(
      `
      MATCH (u:User {id: $userId})
      CREATE (t:Thought {
        id: $id,
        userId: $userId,
        text: $text,
        kind: $kind,
        status: $status,
        scopeConversationId: $scopeConversationId,
        tags: $tags,
        createdAt: datetime($now),
        updatedAt: datetime($now)
      })
      CREATE (u)-[:HAS_THOUGHT]->(t)
      WITH u, t
      OPTIONAL MATCH (m:Message {id: $sourceMessageId})
      FOREACH (msg IN CASE WHEN m IS NULL THEN [] ELSE [m] END |
        CREATE (t)-[:FROM_MESSAGE]->(msg)
      )
      WITH u, t, m
      OPTIONAL MATCH (pc:Conversation {id: $pinToConversationId})
      FOREACH (conv IN CASE WHEN pc IS NULL THEN [] ELSE [pc] END |
        MERGE (t)-[p:PINNED_IN]->(conv)
        ON CREATE SET p.pinnedBy = $userId, p.pinnedAt = datetime($now)
      )
      RETURN t { .id, .text, .kind, .status, .createdAt, .updatedAt, .captureMethod, .scopeConversationId, tags: coalesce(t.tags, []), hasSourceMessage: m IS NOT NULL, sourceMessageId: m.id, sourceConversationId: m.conversationId, pinned: $pinToConversationId IS NOT NULL } AS thought
      `,
      {
        userId,
        id,
        text: text.trim(),
        kind,
        status,
        now,
        tags: extractTagsFromMessage(text).map(tag => tag.name),
        scopeConversationId: scopeConversationId ?? null,
        sourceMessageId: sourceMessageId ?? null,
        pinToConversationId: pinToConversationId ?? null,
      }
    );
    const result = pinToConversationId ? await session.executeWrite(async tx => {
      await acquireContextAclLocks(tx,{userIds:[userId],conversationId:pinToConversationId});
      if (!await checkContextWriteAccess(tx,userId,pinToConversationId)) throw new ContextLaneError(403,'Only current community admins can share announcements.');
      return persist(tx);
    }) : await persist(session);

    if (result.records.length === 0) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const thought = toJS(result.records[0].get('thought')) as Record<string, unknown>;

    const io = req.app.get('io');
    if (io) {
      io.to(`user:${userId}`).emit('thought:created', { thought });
      if (pinToConversationId) {
        await publishConversationEvent(io, pinToConversationId, 'thought:pinned', {
          conversationId: pinToConversationId,
          thought: { ...thought, pinned: true, pinnedBy: userId, pinnedAt: now, authorId: userId },
        });
      }
    }

    res.status(201).json(thought);
  } catch (err) {
    if (err instanceof ContextLaneError) { res.status(err.statusCode).json({error:err.message}); return; }
    console.error('POST /api/thoughts error:', err);
    res.status(500).json({ error: 'Failed to create thought' });
  } finally {
    await session.close();
  }
});

/**
 * PATCH /api/thoughts/:id
 * Body: { text?, kind?, status? }
 * Update the current user's thought. Ownership enforced via userId.
 */
router.patch('/:id', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { id } = req.params;
  const { text, kind, status } = req.body ?? {};

  if (text !== undefined) {
    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'text must be a non-empty string' });
      return;
    }
    if (text.length > MAX_TEXT_LENGTH) {
      res.status(400).json({ error: `text must be ≤ ${MAX_TEXT_LENGTH} characters` });
      return;
    }
  }
  if (kind !== undefined && !VALID_KINDS.has(kind)) {
    res.status(400).json({ error: `kind must be one of: ${[...VALID_KINDS].join(', ')}` });
    return;
  }
  if (status !== undefined && !VALID_STATUSES.has(status)) {
    res.status(400).json({ error: `status must be one of: ${[...VALID_STATUSES].join(', ')}` });
    return;
  }

  const session = getDriver().session();
  try {
    const now = new Date().toISOString();

    const result = await session.executeWrite(async tx => {
      await acquireContextAclLocks(tx,{userIds:[userId]});
      await assertAnnouncementThoughtMutation(tx,userId,String(id));
      return tx.run(
      `
      MATCH (u:User {id: $userId})-[:HAS_THOUGHT]->(t:Thought {id: $id})
      WHERE t.lane IS NULL OR t.lane <> 'context'
      SET t.text      = CASE WHEN $text   IS NOT NULL THEN $text   ELSE t.text   END,
          t.tags      = CASE WHEN $text IS NOT NULL AND coalesce(t.captureMethod, '') <> 'reply-tag' THEN $tags ELSE t.tags END,
          t.kind      = CASE WHEN $kind   IS NOT NULL THEN $kind   ELSE t.kind   END,
          t.status    = CASE WHEN $status IS NOT NULL THEN $status ELSE t.status END,
          t.updatedAt = datetime($now)
      RETURN t { .id, .text, .kind, .status, .createdAt, .updatedAt, .captureMethod, .feed, tags: coalesce(t.tags, []) } AS thought
      `,
      {
        userId,
        id,
        text: text !== undefined ? text.trim() : null,
        tags: text !== undefined ? extractTagsFromMessage(text).map(tag => tag.name) : null,
        kind: kind ?? null,
        status: status ?? null,
        now,
      }
    );
    });

    if (result.records.length === 0) {
      res.status(404).json({ error: 'Thought not found or not owned by you' });
      return;
    }

    const thought = toJS(result.records[0].get('thought'));

    const io = req.app.get("io");
    if (io) {
      io.to(`user:${userId}`).emit("thought:updated", { thought });
      // also notify conversations where it is pinned or shared
      try {
        const convs = await session.run(`MATCH (t:Thought {id: $id})-[:PINNED_IN|PINNED_TO|SHARED_IN]->(c:Conversation) RETURN DISTINCT c.id AS cid`, { id });
        for (const rec of convs.records) {
          await publishConversationEvent(io, rec.get("cid") as string, "thought:updated", { thought });
        }
      } catch (e) { /* ignore */ }
    }

    res.json(thought);
  } catch (err) {
    if (err instanceof ContextLaneError) { res.status(err.statusCode).json({error:err.message}); return; }
    console.error('PATCH /api/thoughts/:id error:', err);
    res.status(500).json({ error: 'Failed to update thought' });
  } finally {
    await session.close();
  }
});

/**
 * DELETE /api/thoughts/:id
 * Deletes the current user's thought. Returns 204 on success.
 */
router.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { id } = req.params;

  const session = getDriver().session();
  try {
    const result = await session.executeWrite(async tx => {
      await acquireContextAclLocks(tx,{userIds:[userId]});
      await assertAnnouncementThoughtMutation(tx,userId,String(id));
      return tx.run(
      `
      MATCH (u:User {id: $userId})-[:HAS_THOUGHT]->(t:Thought {id: $id})
      WHERE t.lane IS NULL OR t.lane <> 'context'
      DETACH DELETE t
      RETURN count(t) AS deleted
      `,
      { userId, id }
    );
    });

    const deleted = result.records[0]?.get('deleted');
    const count = typeof deleted === 'object' && deleted !== null && 'toNumber' in deleted
      ? (deleted as { toNumber: () => number }).toNumber()
      : Number(deleted);

    if (count === 0) {
      res.status(404).json({ error: 'Thought not found or not owned by you' });
      return;
    }

    res.status(204).send();
  } catch (err) {
    if (err instanceof ContextLaneError) { res.status(err.statusCode).json({error:err.message}); return; }
    console.error('DELETE /api/thoughts/:id error:', err);
    res.status(500).json({ error: 'Failed to delete thought' });
  } finally {
    await session.close();
  }
});

/**
 * PUT /api/thoughts/:id/collapsed  { collapsed: boolean }
 * The viewer's own collapse preference for any Stream entry they can read
 * (OpenChat-q60e). It follows the entry into every Stream surface and never
 * changes what other participants see.
 */
router.put('/:id/collapsed', requireAuth, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { id } = req.params;
  const { collapsed } = req.body ?? {};
  if (typeof collapsed !== 'boolean') {
    res.status(400).json({ error: 'collapsed must be a boolean' });
    return;
  }

  const session = getDriver().session();
  try {
    // Readable = own entry, pinned to a chat the viewer is in, or a tag capture
    // from a chat the viewer is in. Same audience as the Stream reads above.
    const result = await session.run(
      `
      MATCH (viewer:User {id: $userId}), (t:Thought {id: $id})
      WHERE ${readableStreamExpr()}
      MATCH (alias:Thought)
      WHERE ${streamAliasExpr()} AND ${readableStreamExpr('alias')}
      ${collapsed
        ? `MERGE (viewer)-[r:${COLLAPSED_REL}]->(alias) ON CREATE SET r.at = datetime()`
        : `OPTIONAL MATCH (viewer)-[r:${COLLAPSED_REL}]->(alias) DELETE r`}
      RETURN alias.id AS id
      `,
      { userId, id }
    );
    if (result.records.length === 0) {
      res.status(404).json({ error: 'Stream entry not found' });
      return;
    }
    // Other open screens and devices of the same viewer stay in sync.
    for (const record of result.records) {
      req.app.get('io')?.to(`user:${userId}`).emit('thought:collapsed', { thoughtId: record.get('id'), collapsed });
    }
    res.json({ id, collapsed });
  } catch (err) {
    console.error('PUT /api/thoughts/:id/collapsed error:', err);
    res.status(500).json({ error: 'Failed to update Stream entry' });
  } finally {
    await session.close();
  }
});

export default router;
