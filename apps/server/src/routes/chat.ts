import { isDatabaseUnavailable } from '../services/databaseHealth.js';
import { websiteRecipientRoutes, type ReviewedWebsiteSend } from './websiteRecipient.js';
import { assertCommunityPosting, CommunityError } from '../services/communities.js';
import { checkContextReadAccess, checkContextWriteAccess } from '../services/contextAccess.js';
import messageContextRoutes from './messageContext.js';
import messageStatusRoutes from './messageStatus.js';
import { peopleSuggestions } from '../services/peopleSuggestions.js';
import { Router, Request, Response } from 'express';
import type { Server as IOServer } from 'socket.io';
import { nanoid } from 'nanoid';
import { createHash } from 'node:crypto';
import neo4j, { type ManagedTransaction } from 'neo4j-driver';
import { publishConversationEvent } from '../services/conversationEvents.js';
import { withConversationLock } from '../services/conversationLock.js';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getDriver } from '../db.js';
import { legacyEmailProjection } from '../privacy/legacyEmailCompat.js';
import { requireAuth } from '../middleware/auth.js';
import { resolveActor } from '../middleware/resolveActor.js';
import { getConnectorPrincipal } from '../lib/ideaflowConnector.js';
import { agentSenderFor } from '../services/agentSender.js';
import { effectivePolicy, resolveSendAs, SendAsError, sentAsOwnerMessageId, type SendAsMode } from '../services/agentSendAs.js';
import { resolveInvitePreview, acceptInviteTransaction, InviteError } from '../services/inviteEntry.js';
import { resolvePublicPersonProjection } from '../services/publicEntryProjection.js';
import { joinUserSocketsToConversation, leaveUserSocketsFromConversation, isUserOnline, broadcastMessageToParticipants, fanoutPushForMessage } from '../websocket/chatHandler.js';
import { processLinkPreviews, loadPreviewsForMessages } from '../services/linkPreview.js';
import { createThoughtsFromMessageTags } from '../services/extractThoughtsFromMessage.js';
import { resolveMentionedUserIds } from '../services/messageMentions.js';
import { connectorMessageId, parseMessageProvenance, provenanceBelongsToSender, scheduleVisionReplyDelivery } from '../services/visionBridge.js';
import { maybeTriggerAssistant } from '../services/assistantTrigger.js';
import { maybeTriggerSecretary } from '../services/secretary.js';
import { maybeTriggerThreadAgent } from '../services/threadAgent.js';
import { isDirectHumanSession } from './profileAgent.js';
import { MESSAGE_ID_BELONGS_TO_SEND, MESSAGE_ID_IN_USE, parseClientMessageId } from '../services/messageId.js';
import { dispatchMessageEvent } from '../services/webhookDispatch.js';
import { embedAndStoreMessage, semanticSearchMessages, embeddingsEnabled } from '../services/embeddings.js';
import { maybeTranscribeMessage } from '../services/transcribeVoice.js';
import { isSingleEmoji, parseEmojiSize } from '../services/emojiMessage.js';
import { answerManagedGroupChange, unlinkedGroupActionsEnabled } from '../services/unlinkedGroupActions.js';
import { CONVERSATIONS_QUERY, UNREAD_TOTAL_QUERY } from '../queries/chatUnread.js';
import { DirectConversationNotAllowedError, ensureDirectConversation } from '../services/directConversation.js';
import { classifyContactDiscoveryQuery } from '../privacy/contactDiscovery.js';
import { DEFAULT_PUBLIC_DISPLAY_NAME } from '../privacy/profilePrivacy.js';
import { isOpenUserDirectoryEnabled } from '../config/features.js';
import { chatOriginForRequestHost } from '../config/publicUrl.js';
import { acquireContextAclLocks } from '../services/contextAccess.js';

// ─── S3/GCS client (lazy-initialised on first use) ───────────────────────────
let _s3: S3Client | null = null;
function getS3(): S3Client {
  if (_s3) return _s3;
  const endpoint = process.env.S3_ENDPOINT;
  const region = process.env.OBJECT_STORAGE_REGION || process.env.AWS_REGION || 'auto';
  const accessKeyId = process.env.OBJECT_STORAGE_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '';
  _s3 = new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true' } : {}),
    credentials: accessKeyId
      ? {
          accessKeyId,
          secretAccessKey,
        }
      : undefined,
  });
  return _s3;
}

const router = Router();
router.use('/message-context', messageContextRoutes);
router.use('/message-status', messageStatusRoutes);

const EXPORT_RANGES = {
  last_hour: { label: 'Last hour', ms: 60 * 60 * 1000 },
  last_day: { label: 'Last day', ms: 24 * 60 * 60 * 1000 },
  last_week: { label: 'Last week', ms: 7 * 24 * 60 * 60 * 1000 },
  last_month: { label: 'Last month', ms: 30 * 24 * 60 * 60 * 1000 },
  all_time: { label: 'All time', ms: null },
} as const;

type ExportRange = keyof typeof EXPORT_RANGES;

function parseExportRange(raw: unknown): ExportRange | null {
  const value = typeof raw === 'string' ? raw : 'last_day';
  return value in EXPORT_RANGES ? value as ExportRange : null;
}

function exportSince(range: ExportRange): string | null {
  const ms = EXPORT_RANGES[range].ms;
  if (ms === null) return null;
  return new Date(Date.now() - ms).toISOString();
}

function safeFilenamePart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'conversation';
}

function sendJsonDownload(res: Response, filename: string, payload: unknown): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.json(payload);
}

// Emit conversation:created to every participant's per-user room. Clients
// (including the picortex bot) listen for this event and immediately join
// the new conversation's room so the very first message isn't dropped.
// See OpenChat-09h.
function emitConversationCreated(
  io: IOServer | undefined,
  conversation: Record<string, unknown> | null
): void {
  if (!io || !conversation) return;
  const conversationId = conversation.id as string | undefined;
  if (!conversationId) return;
  const participants = Array.isArray(conversation.participants)
    ? (conversation.participants as Array<{ user?: { id?: string } }>)
    : [];
  const seen = new Set<string>();
  for (const p of participants) {
    const pid = p?.user?.id;
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    io.to(`user:${pid}`).emit('conversation:created', {
      conversationId,
      conversation
    });
  }
}

// Helper to convert Neo4j types to JS
function toJS(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object' && 'toNumber' in (value as object)) {
    return (value as { toNumber: () => number }).toNumber();
  }
  if (typeof value === 'object' && 'toString' in (value as object) && 'year' in (value as object)) {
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

// GET /api/chat/conversations - List user's conversations
// Omits DM conversations where the other participant has blocked me (OpenChat-46p).
// Includes containsBot field (OpenChat-ds3).
router.get('/conversations', resolveActor, async (req: Request, res: Response, next) => {
  const session = getDriver().session();
  const userId = req.user!.userId;

  try {
    const result = await session.run(CONVERSATIONS_QUERY, { userId });

    const conversations = result.records.map(r => toJS(r.get('conversation')));
    res.json(conversations);
  } catch (error) {
    if (isDatabaseUnavailable(error)) { next(error); return; }
    console.error('Error fetching conversations:', error);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/unread-total - Total unread messages for the navbar badge.
// JWT-only: embedded clients mint a short-lived user JWT before polling.
router.get('/unread-total', requireAuth, async (req: Request, res: Response, next) => {
  const session = getDriver().session();
  const userId = req.user!.userId;

  try {
    const result = await session.run(UNREAD_TOTAL_QUERY, { userId });
    const unreadTotal = result.records[0]?.get('unreadTotal');
    res.json({ unreadTotal: unreadTotal ? toJS(unreadTotal) : 0 });
  } catch (error) {
    if (isDatabaseUnavailable(error)) { next(error); return; }
    console.error('Error fetching unread total:', error);
    res.status(500).json({ error: 'Failed to fetch unread total' });
  } finally {
    await session.close();
  }
});

// POST /api/chat/conversations - Create a conversation (1:1 or group)
router.post('/conversations', resolveActor, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { participantIds, title, type = 'direct' } = req.body;

  if (!Array.isArray(participantIds)
      || participantIds.some((id: unknown) => typeof id !== 'string')) {
    res.status(400).json({ error: 'participantIds required' });
    return;
  }

  // Direct messages use the shared exact-participant dedup path. Quiet-match
  // connections call this same helper, so human DMs cannot drift into a
  // second implementation.
  if (type === 'direct') {
    if (participantIds.length === 0) {
      res.status(400).json({ error: 'participantIds required' });
      return;
    }
    const otherIds = [...new Set(
      (participantIds as string[]).filter((id) => id !== userId),
    )];
    if (otherIds.length > 1) {
      res.status(400).json({ error: 'Direct conversations require exactly two participants' });
      return;
    }
    try {
      const result = await ensureDirectConversation(
        userId,
        otherIds[0] ?? userId,
        req.app.get('io') as IOServer | undefined,
        typeof title === 'string' ? title : undefined,
      );
      res.status(result.created ? 201 : 200).json(result.conversation);
    } catch (error) {
      if (error instanceof DirectConversationNotAllowedError) {
        res.status(404).json({ error: 'Participant unavailable' });
        return;
      }
      console.error('Error ensuring direct conversation:', error);
      res.status(500).json({ error: 'Failed to create conversation' });
    }
    return;
  }

  if (type !== 'group') {
    res.status(400).json({ error: 'type must be direct or group' });
    return;
  }

  const otherParticipantIds = [...new Set(
    (participantIds as string[]).filter((id) => id !== userId),
  )];
  const groupTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
  if (otherParticipantIds.length === 0 && !groupTitle) {
    res.status(400).json({ error: 'A group name is required when creating a group without other participants' });
    return;
  }

  const session = getDriver().session();
  const conversationId = nanoid();
  const now = new Date().toISOString();
  const allParticipants = [userId, ...otherParticipantIds];

  try {
    // UNWIND [] returns no rows, so only run the availability check when the
    // group starts with other members. A solo group still creates the owner
    // relationship below and remains type=group for later additions.
    if (otherParticipantIds.length > 0) {
      const participantCheck = await session.run(`
        MATCH (actor:User {id: $userId})
        UNWIND $participantIds AS participantId
        OPTIONAL MATCH (target:User {id: participantId})
        WITH actor, collect(target) AS targets
        RETURN size(targets) = size($participantIds)
          AND all(target IN targets WHERE
            NOT EXISTS { MATCH (actor)-[:BLOCKED]->(target) }
            AND NOT EXISTS { MATCH (target)-[:BLOCKED]->(actor) }
          ) AS allowed
      `, { userId, participantIds: otherParticipantIds });

      if (participantCheck.records[0]?.get('allowed') !== true) {
        res.status(404).json({ error: 'Participant unavailable' });
        return;
      }
    }

    const result = await session.run(`
      CREATE (c:Conversation {
        id: $id,
        title: $title,
        type: $type,
        createdAt: datetime($now),
        updatedAt: datetime($now),
        lastMessageAt: datetime($now)
      })
      WITH c
      UNWIND $participants AS pid
      MATCH (u:User {id: pid})
      CREATE (u)-[rel:PARTICIPATES_IN {
        joinedAt: datetime($now),
        role: CASE WHEN pid = $userId THEN 'owner' ELSE 'member' END
      }]->(c)
      WITH c, collect({user: u {.id, .name, .avatarUrl, .presenceStatus, .statusMessage, profileStatus: CASE WHEN u.profileStatusText IS NOT NULL OR u.profileStatusEmoji IS NOT NULL THEN { text: u.profileStatusText, emoji: u.profileStatusEmoji, updatedAt: u.profileStatusUpdatedAt } ELSE null END, .lastSeenAt, .isBot, ${legacyEmailProjection('u')}}, role: rel.role}) AS participants
      RETURN c { .*, participants: participants } AS conversation
    `, {
      id: conversationId,
      title: groupTitle,
      type,
      now,
      participants: allParticipants,
      userId
    });

    const conversation = toJS(result.records[0].get('conversation')) as
      | Record<string, unknown>
      | null;

    // Notify all participants (including creator, for consistency) via their
    // per-user socket rooms so their clients can auto-join the new room.
    const io = req.app.get('io') as IOServer | undefined;
    emitConversationCreated(io, conversation);

    if (io) {
      for (const pid of allParticipants) {
        await joinUserSocketsToConversation(io, pid, conversationId);
      }
    }

    res.status(201).json(conversation);
  } catch (error) {
    console.error('Error creating conversation:', error);
    res.status(500).json({ error: 'Failed to create conversation' });
  } finally {
    await session.close();
  }
});

// Helper: load full conversation with participants (used by mutating endpoints
// that need to broadcast a fresh shape to clients). Returns null if the
// conversation has no participants left (i.e. fully drained group).
export async function loadConversation(
  session: Pick<ManagedTransaction, 'run'>,
  conversationId: string
): Promise<Record<string, unknown> | null> {
  const result = await session.run(`
    MATCH (c:Conversation {id: $conversationId})
    OPTIONAL MATCH (participant:User)-[rel:PARTICIPATES_IN]->(c)
    WITH c, collect(
      CASE WHEN participant IS NULL THEN NULL
      ELSE {user: participant {.id, .name, .avatarUrl, .presenceStatus, .statusMessage, profileStatus: CASE WHEN participant.profileStatusText IS NOT NULL OR participant.profileStatusEmoji IS NOT NULL THEN { text: participant.profileStatusText, emoji: participant.profileStatusEmoji, updatedAt: participant.profileStatusUpdatedAt } ELSE null END, .lastSeenAt, .isBot, ${legacyEmailProjection('participant')}}, role: rel.role}
      END
    ) AS rawParticipants
    WITH c, [p IN rawParticipants WHERE p IS NOT NULL] AS participants
    RETURN c {
      .*,
      participants: participants
    } AS conversation
  `, { conversationId });
  if (result.records.length === 0) return null;
  return toJS(result.records[0].get('conversation')) as Record<string, unknown>;
}

// Emit conversation:updated to every current participant's user-room.
function emitConversationUpdated(
  io: IOServer | undefined,
  conversation: Record<string, unknown> | null
): void {
  if (!io || !conversation) return;
  const conversationId = conversation.id as string | undefined;
  if (!conversationId) return;
  const participants = Array.isArray(conversation.participants)
    ? (conversation.participants as Array<{ user?: { id?: string } }>)
    : [];
  const seen = new Set<string>();
  for (const p of participants) {
    const pid = p?.user?.id;
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    io.to(`user:${pid}`).emit('conversation:updated', { conversationId, conversation });
  }
}

// PATCH /api/chat/conversations/:id/participants/me — set mute state for
// the calling user on this conversation (OpenChat-aes). Body:
//   { mutedUntil: ISO-8601 string | 'always' | null }
// Stored as a property on the user's PARTICIPATES_IN edge. Other devices
// of the same user pick it up on next /conversations refresh.
router.patch('/conversations/:id/participants/me', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const id = req.params.id as string;
  const { mutedUntil } = (req.body ?? {}) as { mutedUntil?: string | null };

  // Validate: either null (unmute), 'always' (forever), or an ISO timestamp
  // in the future. Reject obvious garbage early.
  let muteValue: string | null;
  if (mutedUntil === null || mutedUntil === undefined) {
    muteValue = null;
  } else if (typeof mutedUntil !== 'string') {
    res.status(400).json({ error: 'mutedUntil must be a string, "always", or null' });
    return;
  } else if (mutedUntil === 'always') {
    muteValue = 'always';
  } else {
    const parsed = Date.parse(mutedUntil);
    if (Number.isNaN(parsed)) {
      res.status(400).json({ error: 'mutedUntil must be a valid ISO-8601 string, "always", or null' });
      return;
    }
    muteValue = new Date(parsed).toISOString();
  }

  try {
    const result = await session.run(
      `MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $id})
       SET rel.mutedUntil = $muteValue
       RETURN rel.mutedUntil AS mutedUntil, c.id AS conversationId`,
      { userId, id, muteValue }
    );

    if (result.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    res.json({
      conversationId: result.records[0].get('conversationId'),
      mutedUntil: result.records[0].get('mutedUntil'),
    });
  } catch (error) {
    console.error('Error updating mute state:', error);
    res.status(500).json({ error: 'Failed to update mute state' });
  } finally {
    await session.close();
  }
});

async function assertConversationMutation(tx: ManagedTransaction, id: string, userId: string, ownerOnly: boolean, allowManaged = false): Promise<void> {
  const result = await tx.run(`MATCH(:User {id:$userId})-[p:PARTICIPATES_IN]->(c:Conversation {id:$id})
    RETURN c.unlinkedGroupId AS managedGroupId,c.communityKind AS communityKind,p.role AS role`, { id,userId });
  if (!result.records.length) throw new InviteError('Conversation not found',404);
  if (result.records[0].get('communityKind') === 'announcements') throw new InviteError('Manage announcements through the community',409);
  if (!allowManaged && result.records[0].get('managedGroupId')) throw new InviteError('Manage membership in the Unlinked group',409);
  if (ownerOnly && result.records[0].get('role') !== 'owner') throw new InviteError('Only the group owner can make this change',403);
}

// PATCH /api/chat/conversations/:id - Update title (owner-only for groups)
router.patch('/conversations/:id', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const id = req.params.id as string;
  const { title, quickEmoji } = req.body as { title?: string; quickEmoji?: string | null };

  // Two independent settings share this route: `title` (group rename, owner
  // only) and `quickEmoji` (the chat's emoji send button, OpenChat-3aiu; any
  // participant may change it, like Messenger's per-chat emoji). `null`
  // resets the emoji to the client default.
  const hasTitle = title !== undefined;
  const hasQuickEmoji = quickEmoji !== undefined;
  if (!hasTitle && !hasQuickEmoji) {
    res.status(400).json({ error: 'title or quickEmoji is required' });
    return;
  }
  if (hasTitle && (typeof title !== 'string' || !title.trim())) {
    res.status(400).json({ error: 'title is required' });
    return;
  }
  if (hasQuickEmoji && quickEmoji !== null && !isSingleEmoji(quickEmoji)) {
    res.status(400).json({ error: 'quickEmoji must be a single emoji or null' });
    return;
  }

  try {
    // Verify participation (and ownership for renames)
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $id})
      RETURN c, rel.role AS role, c.unlinkedGroupId AS managedGroupId
    `, { userId, id });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    // A managed chat's name is the Unlinked group's: forward the rename (switch on) or refuse.
    if (hasTitle && check.records[0].get('managedGroupId')) { if (hasQuickEmoji && unlinkedGroupActionsEnabled()) { res.status(400).json({ error: 'Change the name and the emoji separately' }); return; } await answerManagedGroupChange(session, res, { groupId: check.records[0].get('managedGroupId'), action: 'rename', actorUserId: userId, name: (title as string).trim().slice(0, 100) }); return; }
    const role = check.records[0].get('role');
    if (hasTitle && role !== 'owner') {
      res.status(403).json({ error: 'Only the group owner can rename' });
      return;
    }

    await withConversationLock(id, async tx => {
      await assertConversationMutation(tx,id,userId,hasTitle,!hasTitle);
      if (hasTitle) {
        await tx.run(`
          MATCH (c:Conversation {id: $id})
          SET c.title = $title, c.updatedAt = datetime($now)
        `, { id, title: (title as string).trim(), now: new Date().toISOString() });
      }
      if (hasQuickEmoji) {
        await tx.run(`
          MATCH (c:Conversation {id: $id})
          SET c.quickEmoji = $quickEmoji
        `, { id, quickEmoji: quickEmoji === null ? null : (quickEmoji as string).trim() });
      }

    });
    await withConversationLock(id, async tx => {
      await assertConversationMutation(tx,id,userId,false,true);
      const conversation = await loadConversation(tx, id);
      const io = req.app.get('io') as IOServer | undefined;
      emitConversationUpdated(io, conversation);
      if (!res.headersSent) res.json(conversation);
    });
  } catch (error) {
    if (res.headersSent) return;
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error updating conversation:', error);
    res.status(500).json({ error: 'Failed to update conversation' });
  } finally {
    await session.close();
  }
});

// POST /api/chat/conversations/:id/participants - Add a member (owner-only, group only)
router.post('/conversations/:id/participants', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const id = req.params.id as string;
  const { userId: targetId } = req.body as { userId?: string };

  if (!targetId || typeof targetId !== 'string') {
    res.status(400).json({ error: 'userId is required' });
    return;
  }

  try {
    // Verify caller is owner of a group
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $id})
      RETURN c.type AS type, rel.role AS role, c.unlinkedGroupId AS managedGroupId
    `, { userId, id });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    // Adding to a managed chat is an Unlinked invitation the person accepts (switch on), or refused.
    if (check.records[0].get('managedGroupId')) { await answerManagedGroupChange(session, res, { groupId: check.records[0].get('managedGroupId'), action: 'invite', actorUserId: userId, actorIsOwner: check.records[0].get('role') === 'owner', targetUserId: targetId }); return; }
    const role = check.records[0].get('role');
    const type = check.records[0].get('type');
    if (type !== 'group') {
      res.status(400).json({ error: 'Cannot add participants to a direct conversation' });
      return;
    }
    if (role !== 'owner') {
      res.status(403).json({ error: 'Only the group owner can add members' });
      return;
    }

    // A block in either direction makes the target unavailable. Return the
    // same response as a missing user so this endpoint cannot probe blocks.
    const userCheck = await session.run(`
      MATCH (actor:User {id: $userId}), (target:User {id: $targetId})
      RETURN NOT EXISTS { MATCH (actor)-[:BLOCKED]->(target) }
        AND NOT EXISTS { MATCH (target)-[:BLOCKED]->(actor) } AS allowed
    `, { userId, targetId });
    if (userCheck.records.length === 0 || userCheck.records[0].get('allowed') !== true) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Idempotent add: MERGE relationship; preserve role/joinedAt if already present
    const now = new Date().toISOString();
    await withConversationLock(id, async tx => {
      await assertConversationMutation(tx,id,userId,true);
      const allowed = await tx.run(`MATCH(actor:User {id:$userId}),(target:User {id:$targetId})
        WHERE NOT EXISTS { MATCH(actor)-[:BLOCKED]->(target) } AND NOT EXISTS { MATCH(target)-[:BLOCKED]->(actor) }
        RETURN target.id AS id`, {userId,targetId});
      if (!allowed.records.length) throw new InviteError('User not found',404);
      const mutation = await tx.run(`
        MATCH (c:Conversation {id: $id}) WHERE c.unlinkedGroupId IS NULL
        MATCH (u:User {id: $targetId})
        MERGE (u)-[rel:PARTICIPATES_IN]->(c)
          ON CREATE SET rel.joinedAt = datetime($now), rel.role = 'member'
        SET c.updatedAt = datetime($now)
        RETURN c.id AS id
      `, { id, targetId, now });
      if (!mutation.records.length) throw new InviteError('Conversation mutation rejected',409);
    });
    await withConversationLock(id, async tx => {
      await assertConversationMutation(tx,id,userId,true);
      const target = await tx.run(`MATCH(:User {id:$targetId})-[:PARTICIPATES_IN]->(:Conversation {id:$id}) RETURN true AS member`, {targetId,id});
      if (!target.records.length) throw new InviteError('Participant no longer present',409);
      const conversation = await loadConversation(tx, id);
      const io = req.app.get('io') as IOServer | undefined;
      if (io && conversation) {
        await joinUserSocketsToConversation(io, targetId, id, tx);

        // Notify all current participants (incl. newly-added) so their clients
        // refresh.
        const participants = (conversation.participants as Array<{ user?: { id?: string } }>) || [];
        const seen = new Set<string>();
        for (const p of participants) {
          const pid = p?.user?.id;
          if (!pid || seen.has(pid)) continue;
          seen.add(pid);
          io.to(`user:${pid}`).emit('participant:added', {
            conversationId: id,
            conversation,
            userId: targetId,
          });
        }
      }

      if (!res.headersSent) res.status(201).json(conversation);
    });

  } catch (error) {
    if (res.headersSent) return;
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error adding participant:', error);
    res.status(500).json({ error: 'Failed to add participant' });
  } finally {
    await session.close();
  }
});

// DELETE /api/chat/conversations/:id/participants/:userId - Remove member or leave
router.delete('/conversations/:id/participants/:userId', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const callerId = req.user!.userId;
  const id = req.params.id as string;
  const targetId = req.params.userId as string;

  try {
    // Caller must be participant
    const callerCheck = await session.run(`
      MATCH (u:User {id: $callerId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $id})
      RETURN c.type AS type, rel.role AS role, c.unlinkedGroupId AS managedGroupId
    `, { callerId, id });

    if (callerCheck.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    const type = callerCheck.records[0].get('type');
    // Leaving or removing someone in a managed chat is done on Unlinked (switch on), or refused.
    if (callerCheck.records[0].get('managedGroupId')) { await answerManagedGroupChange(session, res, { groupId: callerCheck.records[0].get('managedGroupId'), action: callerId === targetId ? 'leave' : 'remove', actorUserId: callerId, actorIsOwner: callerCheck.records[0].get('role') === 'owner', ...(callerId === targetId ? {} : { targetUserId: targetId }), fallbackError: 'Leave or manage membership in the Unlinked group' }); return; }
    const callerRole = callerCheck.records[0].get('role');
    if (type !== 'group') {
      res.status(400).json({ error: 'Cannot remove participants from a direct conversation' });
      return;
    }

    const isSelf = callerId === targetId;
    if (!isSelf && callerRole !== 'owner') {
      res.status(403).json({ error: 'Only the group owner can remove other members' });
      return;
    }

    // Owner leaving with other members still present: block. Force a transfer
    // (or removal of others first) — simpler to keep the invariant for now.
    if (isSelf && callerRole === 'owner') {
      const countResult = await session.run(`
        MATCH (:User)-[:PARTICIPATES_IN]->(c:Conversation {id: $id})
        RETURN count(*) AS n
      `, { id });
      const n = countResult.records[0]?.get('n')?.toNumber?.() ?? 0;
      if (n > 1) {
        res.status(400).json({ error: 'Owner cannot leave a group with other members. Remove members first.' });
        return;
      }
    }

    await withConversationLock(id, async tx => {
      await assertConversationMutation(tx,id,callerId,!isSelf);
      if (isSelf) {
        const owner = await tx.run(`MATCH(:User {id:$callerId})-[p:PARTICIPATES_IN]->(c:Conversation {id:$id})
          OPTIONAL MATCH(:User)-[other:PARTICIPATES_IN]->(c) RETURN p.role AS role,count(other) AS n`, {id,callerId});
        if (owner.records[0]?.get('role') === 'owner' && Number(owner.records[0].get('n')) > 1) throw new InviteError('Owner cannot leave a group with other members. Remove members first.',400);
      }
      const mutation = await tx.run(`
          MATCH (u:User {id: $targetId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $id})
          WHERE c.unlinkedGroupId IS NULL
          DELETE rel
          SET c.updatedAt = datetime($now)
          RETURN c.id AS id
        `, { id, targetId, now: new Date().toISOString() });
      if (!mutation.records.length) throw new InviteError('Participant mutation rejected',409);
    });
    await withConversationLock(id, async tx => {
      const after = await loadConversation(tx, id);
      const participants = (after?.participants ?? []) as Array<{user:{id:string}}>;
      if (participants.some(p => p.user.id === targetId)) return;
      const io = req.app.get('io') as IOServer | undefined;
      if (io) {
        leaveUserSocketsFromConversation(io,targetId,id);
        io.to(`user:${targetId}`).emit('participant:removed',{conversationId:id,userId:targetId});
        for (const {user} of participants) io.to(`user:${user.id}`).emit('participant:removed',{conversationId:id,userId:targetId,conversation:after});
      }
    });

    res.json({ ok: true });
  } catch (error) {
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error removing participant:', error);
    res.status(500).json({ error: 'Failed to remove participant' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/conversations/:id - Get conversation with participants
router.get('/conversations/:id', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const { id } = req.params;

  try {
    const result = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $id})
      MATCH (participant:User)-[rel:PARTICIPATES_IN]->(c)
      RETURN c, CASE WHEN c.communityKind = 'announcements' THEN EXISTS { MATCH (u)-[cm:IN_OPENCHAT_COMMUNITY]->(:OpenChatCommunity {id:c.communityId}) WHERE cm.role IN ['owner','admin'] } ELSE true END AS canPost, collect({user: participant {.id, .name, .avatarUrl, .presenceStatus, .statusMessage, profileStatus: CASE WHEN participant.profileStatusText IS NOT NULL OR participant.profileStatusEmoji IS NOT NULL THEN { text: participant.profileStatusText, emoji: participant.profileStatusEmoji, updatedAt: participant.profileStatusUpdatedAt } ELSE null END, .lastSeenAt, .isBot, ${legacyEmailProjection('participant')}}, role: rel.role}) AS participants
    `, { userId, id });

    if (result.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const conv = toJS(result.records[0].get('c').properties) as Record<string, unknown>;
    const participants = toJS(result.records[0].get('participants'));
    res.json({ ...conv, participants, canPost: result.records[0].get('canPost') !== false });
  } catch (error) {
    console.error('Error fetching conversation:', error);
    res.status(500).json({ error: 'Failed to fetch conversation' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/conversations/:id/export?range=last_day
// Download a user's copy of one conversation's recent history. The participant
// check mirrors the read endpoints; no messages from conversations the user
// is no longer in are exported.
router.get('/conversations/:id/export', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const { id } = req.params;
  const range = parseExportRange(req.query.range);

  if (!range) {
    res.status(400).json({ error: `range must be one of: ${Object.keys(EXPORT_RANGES).join(', ')}` });
    return;
  }

  const since = exportSince(range);

  try {
    const result = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $id})
      CALL {
        WITH c
        MATCH (participant:User)-[rel:PARTICIPATES_IN]->(c)
        RETURN collect({
          user: participant { .id, .name, .avatarUrl, .isBot, ${legacyEmailProjection('participant')} },
          role: rel.role,
          joinedAt: rel.joinedAt
        }) AS participants
      }
      CALL {
        WITH c
        MATCH (m:Message {conversationId: c.id})
        WHERE $since IS NULL OR m.createdAt >= datetime($since)
        MATCH (sender:User {id: m.senderId})
        OPTIONAL MATCH (reactor:User)-[reaction:REACTED]->(m)
        WITH m, sender, collect({
          emoji: reaction.emoji,
          kind: reaction.kind,
          href: reaction.href,
          userId: reactor.id,
          name: reactor.name
        }) AS rawReactions
        RETURN collect(m {
          .*,
          sender: sender { .id, .name, .avatarUrl, .isBot, ${legacyEmailProjection('sender')} },
          reactions: [r IN rawReactions WHERE r.emoji IS NOT NULL]
        }) AS messages
      }
      RETURN c { .*, participants: participants } AS conversation, messages
    `, { userId, id, since });

    if (result.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const conversation = toJS(result.records[0].get('conversation')) as Record<string, unknown>;
    const messages = (toJS(result.records[0].get('messages')) as Record<string, unknown>[])
      .map((msg) => {
        if (typeof msg.attachments === 'string') {
          try { msg.attachments = JSON.parse(msg.attachments); } catch { /* leave raw */ }
        }
        return msg;
      })
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

    if (messages.length > 0) {
      const previewMap = await loadPreviewsForMessages(messages.map(m => m.id as string));
      for (const msg of messages) {
        const previews = previewMap.get(msg.id as string);
        if (previews?.length) msg.linkPreviews = previews;
      }
    }

    const title = typeof conversation.title === 'string' && conversation.title.trim()
      ? conversation.title
      : conversation.type === 'direct'
        ? 'direct-chat'
        : 'group-chat';
    const exportedAt = new Date().toISOString();

    sendJsonDownload(res, `openchat-${safeFilenamePart(title)}-${range}.json`, {
      schema: 'openchat.conversation_export.v1',
      exportedAt,
      range: { key: range, label: EXPORT_RANGES[range].label, since },
      conversation,
      messageCount: messages.length,
      messages,
    });
  } catch (error) {
    console.error('Error exporting conversation:', error);
    res.status(500).json({ error: 'Failed to export conversation' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/conversations/:id/messages - Get messages (paginated)
router.get('/conversations/:id/messages', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const { id } = req.params;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
  const before = req.query.before as string | undefined;

  try {
    // Verify user is participant
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $id})
      RETURN c
    `, { userId, id });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    // OpenChat-uxj: hydrate reply target inline so clients render reply
    // quote bubbles without an extra round-trip per message.
    const replyHydrate = `
        CALL {
          WITH m
          OPTIONAL MATCH (reply:Message {id: m.replyToId})
          OPTIONAL MATCH (replySender:User)-[:SENT]->(reply)
          RETURN CASE
            WHEN reply IS NULL THEN NULL
            ELSE {
              id: reply.id,
              content: left(reply.content, 200),
              senderId: reply.senderId,
              sender: { id: replySender.id, name: replySender.name, ${legacyEmailProjection('replySender')} },
              messageType: reply.messageType
            }
          END AS replyTo
        }`;

    const query = before
      ? `
        MATCH (m:Message {conversationId: $id})
        WHERE m.createdAt < datetime($before)
        MATCH (sender:User {id: m.senderId})
        CALL {
          WITH m
          OPTIONAL MATCH (reactor:User)-[r:REACTED]->(m)
          WITH r.emoji AS emoji, r.kind AS kind, r.href AS href, count(*) AS cnt, collect(reactor.id) AS reactors
          WHERE emoji IS NOT NULL
          RETURN collect({ emoji: emoji, count: cnt, byMe: $userId IN reactors, kind: kind, href: href }) AS reactions
        }
        ${replyHydrate}
        RETURN m { .*, sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} }, reactions: reactions, replyTo: replyTo } AS message
        ORDER BY m.createdAt DESC
        LIMIT $limit
      `
      : `
        MATCH (m:Message {conversationId: $id})
        MATCH (sender:User {id: m.senderId})
        CALL {
          WITH m
          OPTIONAL MATCH (reactor:User)-[r:REACTED]->(m)
          WITH r.emoji AS emoji, r.kind AS kind, r.href AS href, count(*) AS cnt, collect(reactor.id) AS reactors
          WHERE emoji IS NOT NULL
          RETURN collect({ emoji: emoji, count: cnt, byMe: $userId IN reactors, kind: kind, href: href }) AS reactions
        }
        ${replyHydrate}
        RETURN m { .*, sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} }, reactions: reactions, replyTo: replyTo } AS message
        ORDER BY m.createdAt DESC
        LIMIT $limit
      `;

    const params = { id, limit: neo4j.int(limit), before, userId };
    const result = check.records[0].get('c')?.properties?.communityKind === 'announcements'
      ? await withConversationLock(id as string,async tx => {
        if (!(await checkContextReadAccess(tx,userId,id as string,req.agentKeyId,req.agentScopes))) throw new InviteError('Conversation not found',404);
        return tx.run(query,params);
      }) : await session.run(query,params);
    const messages = result.records.map(r => {
      const msg = toJS(r.get('message')) as Record<string, unknown>;
      if (msg && typeof msg.attachments === 'string') {
        try { msg.attachments = JSON.parse(msg.attachments as string); } catch { /* leave as string */ }
      }
      return msg;
    }).reverse();

    // Attach link previews (OpenChat-hq2)
    if (messages.length > 0) {
      const ids = messages.map(m => m.id as string);
      const previewMap = await loadPreviewsForMessages(ids);
      for (const msg of messages) {
        const previews = previewMap.get(msg.id as string);
        if (previews && previews.length > 0) {
          msg.linkPreviews = previews;
        }
      }
    }

    // hasMore: if we got exactly `limit` records back, there are probably older
    // messages. We don't run a separate COUNT query for perf — one extra fetch
    // that returns 0 rows is the acceptable edge case.
    const hasMore = result.records.length === limit;
    res.json({ messages, hasMore });
  } catch (error) {
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error fetching messages:', error);
    res.status(500).json({ error: 'Failed to fetch messages' });
  } finally {
    await session.close();
  }
});

// PATCH /api/chat/conversations/:id/read — mark caller's lastReadAt = now (OpenChat-0nj)
// Also returns per-participant lastReadAt map and online status so the client
// can infer tick state without a separate round-trip.
router.patch('/conversations/:id/read', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const { id: conversationId } = req.params;
  const now = new Date().toISOString();

  try {
    // Verify user is participant and update their lastReadAt on the edge.
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
      SET rel.lastReadAt = datetime($now)
      REMOVE rel.markedUnreadAt
      RETURN c
    `, { userId, conversationId, now });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    // Fetch all participant lastReadAt values to include in the emit.
    const participantResult = await session.run(`
      MATCH (u:User)-[rel:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
      RETURN u.id AS userId, rel.lastReadAt AS lastReadAt
    `, { conversationId });

    const readMap: Record<string, string | null> = {};
    const onlineMap: Record<string, boolean> = {};
    for (const r of participantResult.records) {
      const uid = r.get('userId') as string;
      const raw = r.get('lastReadAt');
      readMap[uid] = raw ? toJS(raw) as string : null;
      onlineMap[uid] = isUserOnline(uid);
    }

    const io = req.app.get('io') as IOServer | undefined;
    if (io) {
      await publishConversationEvent(io, conversationId as string, 'read:updated', {
        conversationId,
        userId,
        lastReadAt: now,
        readMap,
        onlineMap,
      });
    }

    res.json({ ok: true, lastReadAt: now, readMap, onlineMap });
  } catch (error) {
    console.error('Error marking read:', error);
    res.status(500).json({ error: 'Failed to mark read' });
  } finally {
    await session.close();
  }
});

// PATCH /api/chat/conversations/:id/unread — mark the conversation unread for
// the caller only (Unlinked native Messages, unlinked-rif). The conversation
// counts as at least one unread until the caller reads it again (the read
// route clears the flag). Other participants' read receipts are unchanged.
router.patch('/conversations/:id/unread', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const { id: conversationId } = req.params;
  try {
    const result = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
      SET rel.markedUnreadAt = datetime($now)
      RETURN c.id AS id
    `, { userId, conversationId, now: new Date().toISOString() });
    if (result.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    res.json({ ok: true, conversationId, markedUnread: true });
  } catch (error) {
    console.error('Error marking unread:', error);
    res.status(500).json({ error: 'Failed to mark unread' });
  } finally {
    await session.close();
  }
});

// POST /api/chat/conversations/:id/messages - Send a message
async function sendChatMessage(req: Request, res: Response, reviewed?: ReviewedWebsiteSend) {
  const userId = req.user!.userId;
  const conversationId = reviewed?.conversationId ?? req.params.id;
  const {
    content: rawContent,
    text,
    messageType = 'text',
    attachments,
    id: clientId,
    clientRequestId,
    replyToId,
    assistantScope,
    emojiSize: rawEmojiSize,
    provenance: rawProvenance,
    sendAs: requestedSendAs,
  } = reviewed ? { content: reviewed.content } : req.body;
  const content = rawContent ?? text;
  // A unified-connector principal must retry with the same clientRequestId; the
  // message id is derived from it so a retry never duplicates (OpenChat-vwgq.10).
  const connectorPrincipal = getConnectorPrincipal(req);
  // Agent-sent stamp: derived from how the request authenticated, never the body.
  const sentBy = agentSenderFor(req);
  if (!sentBy && requestedSendAs !== undefined) {
    res.status(400).json({ error: 'sendAs is only for messages an agent sends', code: 'send_as_human' });
    return;
  }
  const idempotentSend = Boolean(reviewed || req.connectorDelegation || connectorPrincipal);
  const provenance = parseMessageProvenance(rawProvenance);
  if (provenance === 'invalid') { res.status(400).json({ error: 'Invalid message provenance' }); return; }
  // Connector and delegated sends derive their id on the server; anyone else may offer one as a retry key.
  const clientMessageId = parseClientMessageId(idempotentSend ? undefined : clientId);
  if (!clientMessageId.ok) { res.status(400).json({ error: clientMessageId.error }); return; }
  if (assistantScope !== undefined && !['conversation','universal'].includes(assistantScope)) { res.status(400).json({error:'Invalid assistant context'}); return; }

  if (req.connectorDelegation && (
    typeof rawContent !== 'string' || !rawContent.trim()
    || typeof clientRequestId !== 'string' || clientRequestId.length < 1 || clientRequestId.length > 200
    || Object.keys(req.body).some((key) => key !== 'content' && key !== 'clientRequestId' && key !== 'sendAs')
  )) {
    res.status(400).json({ error: 'Delegated sends require content and a stable message id' });
    return;
  }
  if (connectorPrincipal && (
    typeof rawContent !== 'string' || !rawContent.trim()
    || typeof clientRequestId !== 'string' || clientRequestId.length < 1 || clientRequestId.length > 200
    || Object.keys(req.body).some((key) => !['content', 'clientRequestId', 'replyToId', 'provenance', 'sendAs'].includes(key))
  )) {
    res.status(400).json({ error: 'Connector sends require content and a stable clientRequestId' });
    return;
  }

  // Card messages are server-internal. Accepting them here would let a human
  // participant or oc_ agent key forge unattributed match cards.
  if (messageType !== 'text') {
    res.status(400).json({ error: "messageType must be 'text'" });
    return;
  }

  // Allow either content OR attachments (images can be sent without caption).
  const hasContent = content && typeof content === 'string' && content.trim();
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
  if (!hasContent && !hasAttachments) {
    res.status(400).json({ error: 'content or attachments is required' });
    return;
  }

  // Validate replyToId shape if present (OpenChat-uxj). We verify it
  // points to a real message in the SAME conversation below — pre-check
  // here just rejects obvious bad input early.
  if (replyToId !== undefined && replyToId !== null && typeof replyToId !== 'string') {
    res.status(400).json({ error: 'replyToId must be a string' });
    return;
  }

  // Hold-to-grow size of an emoji-only message (OpenChat-3aiu).
  const emojiSize = parseEmojiSize(rawEmojiSize, content);
  if (!emojiSize.ok) {
    res.status(400).json({ error: emojiSize.error });
    return;
  }

  // Validate attachments shape if present
  if (hasAttachments) {
    if ((attachments as unknown[]).length > MAX_ATTACHMENTS_PER_MESSAGE) {
      res.status(400).json({ error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message` });
      return;
    }
    for (const a of attachments as unknown[]) {
      const att = a as Record<string, unknown>;
      if (!att.url || typeof att.url !== 'string') {
        res.status(400).json({ error: 'Each attachment must have a url' });
        return;
      }
      if (!att.mimeType || typeof att.mimeType !== 'string') {
        res.status(400).json({ error: 'Each attachment must have a mimeType' });
        return;
      }
    }
  }

  const session = getDriver().session();
  try {
    // As agent or as the owner, within the owner's policy (services/agentSendAs).
    // A refusal waits until after the idempotent-retry lookup below, so a send
    // that already happened is answered as such even if the policy changed since.
    let sendAsMode: SendAsMode | null = null;
    let sendAsRefusal: SendAsError | null = null;
    if (sentBy) {
      try { sendAsMode = resolveSendAs(await effectivePolicy(session, userId, sentBy), requestedSendAs); }
      catch (error) {
        if (!(error instanceof SendAsError)) throw error;
        sendAsRefusal = error;
      }
    }
    if (sendAsRefusal && !idempotentSend) {
      res.status(sendAsRefusal.status).json({ error: sendAsRefusal.message, code: sendAsRefusal.code });
      return;
    }
    const publicStamp = sendAsMode === 'agent' ? sentBy : null;
    // Verify participation and check blocks in both directions. Match the
    // socket path's anti-probe behavior: blocked sends report success but are
    // neither persisted nor delivered.
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
      RETURN c, exists {
        MATCH (other:User)-[:PARTICIPATES_IN]->(c)
        WHERE other.id <> u.id
          AND ((u)-[:BLOCKED]->(other) OR (other)-[:BLOCKED]->(u))
      } AS blockedRelationship
    `, { userId, conversationId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    if (check.records[0].get('blockedRelationship') === true) {
      if (reviewed) res.status(409).json({ error: 'The website representative is unavailable.' });
      else res.status(200).json({ success: true, dropped: true });
      return;
    }

    // Validate replyToId points to a message in THIS conversation
    // (OpenChat-uxj). Cross-conversation replies are rejected — they'd
    // leak content from a chat the recipients aren't part of.
    if (replyToId) {
      const replyCheck = await session.run(
        `MATCH (m:Message {id: $replyToId})-[:IN_CONVERSATION]->(c:Conversation {id: $conversationId})
         RETURN m.id AS id`,
        { replyToId, conversationId }
      );
      if (replyCheck.records.length === 0) {
        res.status(400).json({ error: 'replyToId does not point to a message in this conversation' });
        return;
      }
    }

    // Provenance names the sender's own Vision note; it is never accepted for
    // someone else's identity, so replies cannot be routed to another owner.
    if (provenance && !(await provenanceBelongsToSender(session, userId, provenance))) {
      res.status(400).json({ error: 'Message provenance must name your own linked Ideaflow account' });
      return;
    }

    // Idempotency: use the client-supplied id (shared with the WebSocket path)
    // so a WS send whose ack was lost, then retried over this REST fallback,
    // collapses to one row via MERGE instead of persisting a duplicate with a
    // fresh nanoid. See OpenChat-60y.
    const derivedId = reviewed ? null : req.connectorDelegation
      ? 'ocd_' + createHash('sha256').update(JSON.stringify([req.connectorDelegation.clientId,
        req.connectorDelegation.connectorGrantId, req.connectorDelegation.connectorUserId,
        req.connectorDelegation.openChatUserId, clientRequestId])).digest('hex')
      : connectorPrincipal
        ? connectorMessageId(userId, conversationId as string, clientRequestId as string)
        : null;
    // A derived id's ocd_/ocu_ shape would tell recipients an agent sent it, so
    // a message sent as the owner gets an ordinary-looking id from the same key.
    const derivedIds = derivedId ? [derivedId, sentAsOwnerMessageId(derivedId)] : [];
    const messageId = reviewed ? reviewed.messageId
      : derivedId ? (sendAsMode === 'me' ? derivedIds[1] : derivedIds[0])
      : clientMessageId.id || nanoid();
    const now = new Date().toISOString();
    // Use caption or fallback for preview
    const messageContent = hasContent ? (idempotentSend ? content as string : (content as string).trim()) : '';
    // attachmentsJson stored as a JSON string in Neo4j
    const attachmentsJson = hasAttachments ? JSON.stringify(attachments) : null;
    // lastMessagePreview for attachment-only messages (photo / voice note / file)
    const hasAudio = hasAttachments && (attachments as { mimeType?: string }[]).some(
      (a) => typeof a?.mimeType === 'string' && a.mimeType.startsWith('audio/')
    );
    const basePreview = messageContent || (hasAttachments ? attachmentsPreview(attachments as { mimeType?: unknown; filename?: unknown }[]) : '');
    // The chat list says so too when an agent sent it for the sender.
    const preview = publicStamp && basePreview ? `AI · ${basePreview}` : basePreview;

    if (idempotentSend) {
      const ids = derivedIds.length ? derivedIds : [messageId];
      const existing = await session.run('MATCH (m:Message) WHERE m.id IN $ids RETURN m { .* } AS message LIMIT 1', { ids });
      if (existing.records.length) {
        const message = toJS(existing.records[0].get('message')) as Record<string, unknown>;
        if (message.senderId !== userId || message.conversationId !== conversationId
          || message.content !== messageContent) {
          res.status(409).json({ error: 'Idempotency key already used' });
          return;
        }
        // A retry asking for the other mode is a conflict, not a silent change.
        const sentAs = message.id === derivedIds[1] ? 'me' : 'agent';
        if (sentBy && derivedIds.length && requestedSendAs !== undefined && requestedSendAs !== sentAs) {
          res.status(409).json({ error: `This message was already sent as ${sentAs === 'me' ? 'you' : 'your agent'}`, code: 'send_as_conflict' });
          return;
        }
        res.status(200).json(message);
        return;
      }
    }
    if (sendAsRefusal) {
      res.status(sendAsRefusal.status).json({ error: sendAsRefusal.message, code: sendAsRefusal.code });
      return;
    }

    // Same @mention resolution as the socket path, so REST and partner sends
    // (Vision, connectors) notify mentioned people too.
    const mentionedUserIds = messageContent
      ? await resolveMentionedUserIds(session, conversationId as string, userId, messageContent)
      : [];

    const announcement = check.records[0].get('c')?.properties?.communityKind === 'announcements';
    const persist = (tx: Pick<ManagedTransaction,'run'>) => tx.run(`
      MATCH (c:Conversation {id: $conversationId})
      MATCH (sender:User {id: $senderId})
      MERGE (m:Message {id: $id})
      ON CREATE SET
        m.content = $content,
        m.senderId = $senderId,
        m.conversationId = $conversationId,
        m.messageType = $messageType,
        m.attachments = $attachmentsJson,
        m.mentions = $mentions,
        // Shown on the message only when the agent label is; a message sent as the
        // owner keeps its Vision provenance in the owner-only MessageProvenance node.
        m.provenanceService = CASE WHEN $sendAsMe THEN null ELSE $provenanceService END,
        // Who actually sent it, from the auth path only (services/agentSender).
        m.sentByKind = $sentByKind,
        m.sentByVia = $sentByVia,
        m.sentByAgentName = $sentByAgentName,
        m.replyToId = $replyToId,
        m.assistantScope = $assistantScope,
        m.emojiSize = $emojiSize,
        m.createdAt = datetime($now),
        m._created = true
      WITH c, sender, m
      // openchat-dkv: an id that already names a message is only a retry of this
      // sender's own message here. Otherwise no row: nothing is linked or returned.
      WHERE ${MESSAGE_ID_BELONGS_TO_SEND} AND (NOT $delegated OR m.content = $content)
      MERGE (m)-[:IN_CONVERSATION]->(c)
      MERGE (sender)-[:SENT]->(m)
      FOREACH (_ IN CASE WHEN coalesce(m._created, false) THEN [1] ELSE [] END |
        SET c.updatedAt = datetime($now),
            c.lastMessageAt = datetime($now),
            c.lastMessagePreview = left($preview, 100))
      // The owner-only truth about agent sends, whatever recipients see.
      FOREACH (_ IN CASE WHEN coalesce(m._created, false) AND $auditVia IS NOT NULL THEN [1] ELSE [] END |
        CREATE (:AgentSendAudit {id: $auditId, ownerId: $senderId, messageId: m.id, conversationId: $conversationId,
          via: $auditVia, agentName: $auditAgentName, keyId: $auditKeyId, sendAs: $auditMode, action: 'send', at: datetime($now)}))
      // Full provenance lives beside the message, never in message projections
      // that recipients, webhooks and agents receive.
      FOREACH (_ IN CASE WHEN coalesce(m._created, false) AND $provenanceJson IS NOT NULL THEN [1] ELSE [] END |
        MERGE (pr:MessageProvenance {messageId: m.id})
        ON CREATE SET pr.json = $provenanceJson, pr.service = $provenanceService,
          pr.senderId = $senderId, pr.createdAt = datetime($now))
      // OpenChat-uxj: hydrate the reply target so clients can render the
      // quote bubble without an extra fetch. OpenChat-60y: also return the
      // participant ids so we can fan out to per-user rooms.
      WITH c, m, sender, coalesce(m._created, false) AS wasCreated
      REMOVE m._created
      WITH c, m, sender, wasCreated
      OPTIONAL MATCH (reply:Message {id: m.replyToId})
      OPTIONAL MATCH (replySender:User)-[:SENT]->(reply)
      MATCH (p:User)-[:PARTICIPATES_IN]->(c)
      RETURN m {
        .*,
        sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} },
        replyTo: CASE
          WHEN reply IS NULL THEN NULL
          ELSE {
            id: reply.id,
            content: left(reply.content, 200),
            senderId: reply.senderId,
            senderName: replySender.name,
            messageType: reply.messageType
          }
        END
      } AS message,
      collect(DISTINCT p.id) AS participantIds,
      wasCreated
    `, {
      id: messageId,
      delegated: idempotentSend,
      mentions: mentionedUserIds,
      provenanceService: provenance ? provenance.service : null,
      sentByKind: publicStamp?.kind ?? null,
      sentByVia: publicStamp?.via ?? null,
      sentByAgentName: publicStamp?.agentName ?? null,
      auditVia: sentBy?.via ?? null,
      auditAgentName: sentBy?.agentName ?? null,
      auditKeyId: sentBy?.keyId ?? null,
      auditMode: sendAsMode,
      sendAsMe: sendAsMode === 'me',
      auditId: sentBy ? nanoid() : null,
      provenanceJson: provenance ? JSON.stringify(provenance) : null,
      content: messageContent,
      senderId: userId,
      conversationId,
      messageType,
      now,
      attachmentsJson,
      replyToId: replyToId ?? null,
      assistantScope: assistantScope ?? null,
      emojiSize: hasAttachments ? null : emojiSize.size,
      preview,
    });
    const result = reviewed ? await session.executeWrite(async tx => {
      await acquireContextAclLocks(tx, { userIds: [userId, reviewed.recipientId], conversationId: conversationId as string });
      const allowed = await tx.run(`
        MATCH (sender:User {id:$userId})-[:PARTICIPATES_IN]->(c:Conversation {id:$conversationId,type:'direct'})
          <-[:PARTICIPATES_IN]-(recipient:User {id:$recipientId})-[:REPRESENTS_WEBSITE]->(:WebsiteBinding {id:$bindingId})
        WHERE NOT (sender)-[:BLOCKED]-(recipient)
          AND NOT EXISTS { MATCH (other:User)-[:PARTICIPATES_IN]->(c) WHERE NOT other.id IN [$userId,$recipientId] }
        RETURN c.id`, { userId, conversationId, recipientId: reviewed.recipientId, bindingId: reviewed.bindingId });
      if (!allowed.records.length) throw new InviteError('The website representative became unavailable.', 409);
      return persist(tx);
    }) : announcement ? await withConversationLock(conversationId as string,async tx => {
      await assertCommunityPosting(tx,userId,conversationId as string);
      if (!(await checkContextWriteAccess(tx,userId,conversationId as string,req.agentKeyId,req.agentScopes))) throw new InviteError('Conversation not found',404);
      return persist(tx);
    },[userId]) : await persist(session);

    if (result.records.length === 0) {
      res.status(409).json({ error: idempotentSend ? 'Idempotency key already used' : MESSAGE_ID_IN_USE });
      return;
    }
    const message = toJS(result.records[0].get('message')) as Record<string, unknown>;
    const participantIds = result.records[0].get('participantIds') as string[];
    const wasCreated = result.records[0].get('wasCreated') === true;
    if (idempotentSend && !wasCreated) {
      // Connector retries return the original row without another broadcast,
      // push, webhook, assistant turn, or thought extraction.
      if (message.senderId !== userId || message.conversationId !== conversationId
        || message.content !== messageContent) {
        res.status(409).json({ error: 'Idempotency key already used' });
        return;
      }
      res.status(200).json(message);
      return;
    }
    // Parse attachments JSON string back to array for the response + broadcast
    if (message && typeof message.attachments === 'string') {
      try { message.attachments = JSON.parse(message.attachments as string); } catch { /* leave as string */ }
    }

    const io = req.app.get('io') as IOServer | undefined;
    // Deliver live to every participant's per-user room, exactly like the
    // WebSocket handler. Without this, messages sent via the REST fallback
    // (mobile users on a China VPN where the WS upgrade is blocked/reset) are
    // persisted but never delivered live. Clients dedupe by message.id, so the
    // sender receiving its own broadcast is harmless. See OpenChat-5q1 / -60y.
    if (io) await broadcastMessageToParticipants(io, conversationId as string, message);
    // Push notifications. The socket send path has always fanned these out; this
    // REST path did not, so a message sent over REST — which is exactly what
    // happens when the sender's socket isn't up yet, e.g. the first message in a
    // freshly created conversation — reached the recipient silently, with no
    // notification. That is the "Robert's first message didn't come through, the
    // second one did" report. Guarded on wasCreated so a client retry of the
    // same message id doesn't notify twice.
    if (wasCreated) {
      void fanoutPushForMessage(conversationId as string, userId, message, mentionedUserIds).catch((err) =>
        console.warn('[push] REST fanout error:', err)
      );
    }
    // A voice note has no text until it is transcribed, so everything that
    // hands the message to an agent as text (webhooks, Assistant, Secretary)
    // waits for the transcript below instead of firing on empty content.
    const isVoiceOnly = hasAudio && !messageContent;
    // Outbound webhooks (openchat bot-channel): push the message to any external
    // subscriber (e.g. groupbrain). Fire-and-forget, no-ops when no subscription.
    if (wasCreated && !isVoiceOnly) dispatchMessageEvent(message, participantIds);
    // A reply to a message sent from Vision goes back to the sender's Vision.
    if (wasCreated) scheduleVisionReplyDelivery(String(message.id), replyToId);
    // Async link preview fetch — non-blocking (OpenChat-hq2)
    if (io) {
      processLinkPreviews(io, message.id as string, conversationId as string, messageContent);
    }
    // Voice transcription — non-blocking, best-effort (openchat-4jn). Whisper
    // transcribes any audio attachment and emits message:transcript.
    if (hasAttachments) {
      void maybeTranscribeMessage(io, message.id as string, conversationId as string, attachments, userId)
        .catch((err) => {
          console.warn('[transcribe] failed:', err);
          return null;
        })
        .then((transcript) => {
          if (!isVoiceOnly) return;
          // Agents still hear about a voice note that could not be
          // transcribed, so the Assistant can say so instead of going silent.
          if (wasCreated) dispatchMessageEvent({ ...message, transcript }, participantIds);
          maybeTriggerAssistant({ senderId: userId, conversationId: conversationId as string, io, messageId: String(message.id) });
          if (transcript) {
            maybeTriggerSecretary({
              senderId: userId,
              conversationId: conversationId as string,
              sourceMessageId: message.id as string,
              content: transcript,
              io,
            });
          }
        });
    }

    // Hashtag → Thought extraction (OpenChat-thoughts-from-tags). Best-
    // effort: errors here log but never break the message send. Fired on
    // a fresh session so we don't block the response. Pass the IO server
    // so each created Thought emits 'thought:created' to the sender's
    // user room → Thoughts tab refreshes live without polling.
    if (messageContent) {
      const tagSession = getDriver().session();
      void createThoughtsFromMessageTags(tagSession, {
        senderId: userId,
        messageId: message.id as string,
        conversationId: conversationId as string,
        content: messageContent,
        // Reply-tagging: a hashtag on a reply tags the PARENT message.
        replyToId: (replyToId as string | undefined) ?? null,
        io,
      })
        .catch((err) => console.warn('[thought-from-tag] background create failed:', err))
        .finally(() => { void tagSession.close(); });
    }

    // Semantic search (openchat-bfn.2): best-effort embed of the new message.
    // Fire-and-forget; never blocks the send. No-ops if OPENAI_API_KEY unset.
    if (messageContent) {
      void embedAndStoreMessage(message.id as string, messageContent)
        .catch((err) => console.warn('[embeddings] REST embed failed:', err));
    }

    // In-app Assistant bot (openchat-bfn.3): if this conversation contains the
    // bot, fire an assistant turn asynchronously. No-ops when the sender is the
    // bot itself (loop guard inside maybeTriggerAssistant).
    if (!isVoiceOnly) {
      // "@agent" tag: the sender's own built-in agent answers about this thread (openchat-6zn).
      // Signed-in people only, once per stored message; a retried send never asks twice.
      if (wasCreated && !reviewed) {
        void maybeTriggerThreadAgent({
          driver: getDriver(), io, senderId: userId, conversationId: conversationId as string, messageId: String(message.id), content: messageContent,
          human: isDirectHumanSession(req),
          broadcast: broadcastMessageToParticipants,
        });
      }
      maybeTriggerAssistant({ senderId: userId, conversationId: conversationId as string, io, messageId: String(message.id) });
      maybeTriggerSecretary({
        senderId: userId,
        conversationId: conversationId as string,
        sourceMessageId: message.id as string,
        content: messageContent,
        io,
      });
    }

    res.status(201).json(message);
  } catch (error) {
    if (error instanceof CommunityError || error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error sending message:', error);
    res.status(500).json({ error: 'Failed to send message' });
  } finally {
    await session.close();
  }
}

router.post('/conversations/:id/messages', resolveActor, (req, res) => sendChatMessage(req, res));
router.use('/website-recipient', websiteRecipientRoutes(sendChatMessage));

// Minimal identity/relationship projection shared by first-party pickers.
router.get('/people-suggestions', resolveActor, peopleSuggestions);
router.post('/people-suggestions', resolveActor, peopleSuggestions);

// GET /api/chat/contacts - Find a user for starting a conversation.
// With OPENCHAT_OPEN_USER_DIRECTORY enabled, an empty query returns the
// paginated default-discoverable directory. Disabling the flag makes empty
// queries return no results again. Explicit profile privacy, mutual blocks,
// and exact-email-only accounts remain excluded from directory browsing.
// Email is intentionally never projected in a discovery response.
router.get('/contacts', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;

  try {
    const discovery = classifyContactDiscoveryQuery(req.query.q, {
      openUserDirectory: isOpenUserDirectoryEnabled(),
    });
    if (discovery.kind === 'empty' || discovery.kind === 'invalid') {
      res.json([]);
      return;
    }

    const rawLimit = parseInt(req.query.limit as string, 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 50, 1), 100);
    const rawOffset = parseInt(req.query.offset as string, 10);
    const offset = Math.min(Math.max(Number.isFinite(rawOffset) ? rawOffset : 0, 0), 100_000);

    // Like every messenger, people you already talk to come first
    // (OpenChat-3n0s): direct chats by most recent activity, then yourself,
    // then people from shared groups, then everyone else. People you already
    // share a conversation with are findable by name whatever their discovery
    // setting — finding them is not discovery. Blocks always apply.
    const query = `
        MATCH (actor:User {id: $userId})
        WITH actor
        MATCH (u:User)
        WITH actor, u, (u.id <> actor.id AND coalesce(u.isBot, false) = false
          AND EXISTS { (actor)-[:PARTICIPATES_IN]->(:Conversation)<-[:PARTICIPATES_IN]-(u) }) AS known
        WHERE (known
               AND NOT (actor)-[:BLOCKED]->(u)
               AND NOT (u)-[:BLOCKED]->(actor)
               AND ($directory = true
                    OR ($name <> '' AND toLower(coalesce(u.name, '')) CONTAINS $name)))
           OR ($directory = true AND (
                 u.id = $userId
                 OR (u.id <> $userId
                     AND NOT (actor)-[:BLOCKED]->(u)
                     AND NOT (u)-[:BLOCKED]->(actor)
                     AND coalesce(u.discoveryMode, 'name') = 'name'
                     AND NOT coalesce(u.name, '') CONTAINS '@')
               ))
           OR ($selfOnly = true AND u.id = $userId)
           OR (u.id = $userId AND (
                 ($email <> '' AND toLower(u.email) = $email)
                 OR ($name <> '' AND toLower(coalesce(u.name, '')) CONTAINS $name)
               ))
           OR (u.id <> $userId
               AND NOT (actor)-[:BLOCKED]->(u)
               AND NOT (u)-[:BLOCKED]->(actor)
               AND coalesce(u.discoveryMode, 'name') <> 'hidden'
               AND (
                 ($email <> '' AND toLower(u.email) = $email)
                 OR ($name <> ''
                     AND coalesce(u.discoveryMode, 'name') = 'name'
                     AND NOT coalesce(u.name, '') CONTAINS '@'
                     AND toLower(coalesce(u.name, '')) CONTAINS $name)
               ))
        OPTIONAL MATCH (actor)-[:PARTICIPATES_IN]->(dm:Conversation {type: 'direct'})<-[:PARTICIPATES_IN]-(u)
        WHERE u.id <> actor.id
        WITH actor, u, known, max(coalesce(dm.lastMessageAt, dm.createdAt)) AS lastDirect, count(dm) > 0 AS direct
        RETURN u { .id,
          name: CASE WHEN u.name IS NULL OR trim(u.name) = '' OR u.name CONTAINS '@'
            THEN $fallbackName ELSE u.name END,
          .avatarUrl, .presenceStatus, .statusMessage, profileStatus: CASE WHEN u.profileStatusText IS NOT NULL OR u.profileStatusEmoji IS NOT NULL THEN { text: u.profileStatusText, emoji: u.profileStatusEmoji, updatedAt: u.profileStatusUpdatedAt } ELSE null END, .lastSeenAt, .isBot,
          sharedConversations: CASE WHEN u.id = actor.id THEN 0
            ELSE COUNT { (u)-[:PARTICIPATES_IN]->(:Conversation)<-[:PARTICIPATES_IN]-(actor) } END
        } AS user
        ORDER BY CASE WHEN direct THEN 0 WHEN u.id = $userId THEN 1 WHEN known THEN 2 ELSE 3 END,
          coalesce(lastDirect, datetime('1970-01-01T00:00:00Z')) DESC,
          CASE WHEN $name <> '' AND toLower(coalesce(u.name, '')) STARTS WITH $name THEN 0 ELSE 1 END,
          toLower(coalesce(u.name, '')), u.id
        SKIP $offset
        LIMIT $limit
      `;

    const result = await session.run(query, {
      userId,
      directory: discovery.kind === 'directory',
      selfOnly: discovery.kind === 'self',
      email: discovery.kind === 'email' ? discovery.normalized : '',
      name: discovery.kind === 'name' ? discovery.normalized : '',
      offset: neo4j.int(offset),
      limit: neo4j.int(limit),
      fallbackName: DEFAULT_PUBLIC_DISPLAY_NAME,
    });
    const contacts = result.records.map(r => toJS(r.get('user')));
    res.json(contacts);
  } catch (error) {
    console.error('Error fetching contacts:', error);
    res.status(500).json({ error: 'Failed to fetch contacts' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/search - Unified search across messages, conversations, and contacts
//
// Query params:
//   q              - search text (required)
//   scope          - 'global' | 'conversation' (default 'global')
//   conversationId - required when scope='conversation'
//   limit          - per-bucket cap (default 20, max 100)
//
// Authorization:
//   - Messages: only ones in conversations where the requesting user
//     PARTICIPATES_IN. The :PARTICIPATES_IN filter in the Cypher is the
//     access-control boundary; without it this endpoint would leak every
//     message in the graph.
//   - Conversations: same — only conversations the user is a member of are
//     considered, and we match by title.
//   - Contacts: default-discoverable users match partial display names;
//     email-only users require an exact complete email. Discovery results
//     never contain email addresses.
//
// Backed by CONTAINS (case-insensitive via toLower) rather than a Neo4j
// full-text index. Reasoning: CONTAINS works against the existing schema
// without a migration, and the message corpus is small for now. We can
// add a fulltext index in a follow-up pass once volume justifies it.
router.get('/search', resolveActor, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const rawQ = (req.query.q ?? '') as string;
  const q = typeof rawQ === 'string' ? rawQ.trim() : '';
  const scope = (req.query.scope as string) === 'conversation' ? 'conversation' : 'global';
  const conversationId = req.query.conversationId as string | undefined;
  // openchat-bfn.2: optional semantic/hybrid mode for the messages bucket.
  // DEFAULT (unset / 'keyword') keeps the existing behavior unchanged.
  const rawMode = (req.query.mode as string) || 'keyword';
  const mode = rawMode === 'semantic' || rawMode === 'hybrid' ? rawMode : 'keyword';
  const rawLimit = parseInt(req.query.limit as string, 10);
  const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 20, 1), 100);

  if (!q) {
    res.status(400).json({ error: 'q is required' });
    return;
  }
  // Guardrail: refuse single-character queries. CONTAINS on a single char
  // scans almost every message; we keep it cheap. Two chars is a reasonable
  // floor for "intent to search".
  if (q.length < 2) {
    res.json({ messages: [], conversations: [], contacts: [] });
    return;
  }
  if (scope === 'conversation' && !conversationId) {
    res.status(400).json({ error: 'conversationId is required when scope=conversation' });
    return;
  }

  const session = getDriver().session();
  try {
    if (scope === 'conversation') {
      // Verify access first to keep the not-found / forbidden cases separable
      // from "empty results".
      const accessCheck = await session.run(`
        MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
        RETURN c
      `, { userId, conversationId });

      if (accessCheck.records.length === 0) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }

      const result = await session.run(`
        MATCH (m:Message {conversationId: $conversationId})
        WHERE m.deletedAt IS NULL
          AND toLower(m.content) CONTAINS toLower($q)
        MATCH (sender:User {id: m.senderId})
        RETURN m {
          .id, .content, .conversationId, .senderId, .createdAt,
          sender: sender { .id, .name, .avatarUrl, .isBot, ${legacyEmailProjection('sender')} }
        } AS message
        ORDER BY m.createdAt DESC
        LIMIT $limit
      `, { conversationId, q, limit: neo4j.int(limit) });

      const messages = result.records.map(r => toJS(r.get('message')));
      res.json({ messages, conversations: [], contacts: [] });
      return;
    }

    // openchat-bfn.2: semantic/hybrid mode for the messages bucket. We still
    // return conversations + contacts via the keyword queries below; only the
    // messages bucket switches to vector search. If embeddings are unavailable
    // (no OPENAI_API_KEY / embed failed), we silently fall through to keyword
    // so behavior degrades gracefully.
    let semanticMessages: unknown[] | null = null;
    if ((mode === 'semantic' || mode === 'hybrid') && embeddingsEnabled()) {
      const hits = await semanticSearchMessages(userId, q, limit);
      if (hits) {
        semanticMessages = hits.map((h) => ({
          content: h.content,
          conversationId: h.conversationId,
          senderName: h.senderName ?? null,
          createdAt: h.createdAt,
          score: h.score,
        }));
      }
    }

    const contactDiscovery = classifyContactDiscoveryQuery(q);

    // Global scope: run three independent searches in parallel.
    //
    // Notes:
    // - Messages query filters on PARTICIPATES_IN, so a user can never get
    //   back a message from a conversation they're not in.
    // - Conversations matches on the conversation TITLE only. Participant
    //   details remain available inside conversations the caller already
    //   belongs to; they are never used as a global people directory.
    // - Contacts follow each target user's discoveryMode.
    //
    // Each query runs on its OWN session: a single Neo4j session cannot run
    // multiple queries concurrently (Promise.all on one session throws
    // "Queries cannot be run directly on a session with an open transaction").
    const runQ = (cypher: string, params: Record<string, unknown>) => {
      const s = getDriver().session();
      return s.run(cypher, params).finally(() => s.close());
    };
    const [messagesResult, conversationsResult, contactsResult] = await Promise.all([
      // Match messages by the conversationId PROPERTY (always set), not the
      // IN_CONVERSATION relationship — the socket send path and others only set
      // the property, so a relationship join silently misses most messages.
      runQ(`
        MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)
        WITH collect(c.id) AS cids
        MATCH (m:Message)
        WHERE m.conversationId IN cids
          AND m.deletedAt IS NULL
          AND toLower(m.content) CONTAINS toLower($q)
        MATCH (sender:User {id: m.senderId})
        MATCH (c:Conversation {id: m.conversationId})
        RETURN m {
          .id, .content, .conversationId, .senderId, .createdAt,
          sender: sender { .id, .name, .avatarUrl, .isBot, ${legacyEmailProjection('sender')} },
          conversationTitle: c.title,
          conversationType: c.type
        } AS message
        ORDER BY m.createdAt DESC
        LIMIT $limit
      `, { userId, q, limit: neo4j.int(limit) }),

      runQ(`
        MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)
        WHERE c.title IS NOT NULL
          AND toLower(c.title) CONTAINS toLower($q)
        CALL {
          WITH c
          MATCH (participant:User)-[:PARTICIPATES_IN]->(c)
          RETURN collect(participant { .id, .name, .avatarUrl, .isBot, ${legacyEmailProjection('participant')} })[0..3] AS participants
        }
        RETURN c {
          .id, .title, .type, .lastMessageAt, .lastMessagePreview,
          participants: participants
        } AS conversation
        ORDER BY c.lastMessageAt DESC
        LIMIT $limit
      `, { userId, q, limit: neo4j.int(limit) }),

      runQ(`
        MATCH (actor:User {id: $userId})
        WITH actor
        MATCH (u:User)
        WHERE ($selfOnly = true AND u.id = $userId)
           OR (u.id = $userId AND (
                 ($contactEmail <> '' AND toLower(u.email) = $contactEmail)
                 OR ($contactName <> '' AND toLower(coalesce(u.name, '')) CONTAINS $contactName)
               ))
           OR (u.id <> $userId
               AND NOT (actor)-[:BLOCKED]->(u)
               AND NOT (u)-[:BLOCKED]->(actor)
               AND coalesce(u.discoveryMode, 'name') <> 'hidden'
               AND (
                 ($contactEmail <> '' AND toLower(u.email) = $contactEmail)
                 OR ($contactName <> ''
                     AND coalesce(u.discoveryMode, 'name') = 'name'
                     AND NOT coalesce(u.name, '') CONTAINS '@'
                     AND toLower(coalesce(u.name, '')) CONTAINS $contactName)
               ))
        RETURN u { .id,
          name: CASE WHEN u.name IS NULL OR trim(u.name) = '' OR u.name CONTAINS '@'
            THEN $fallbackName ELSE u.name END,
          .avatarUrl, .presenceStatus, .statusMessage, profileStatus: CASE WHEN u.profileStatusText IS NOT NULL OR u.profileStatusEmoji IS NOT NULL THEN { text: u.profileStatusText, emoji: u.profileStatusEmoji, updatedAt: u.profileStatusUpdatedAt } ELSE null END, .lastSeenAt, .isBot,
          sharedConversations: CASE WHEN u.id = actor.id THEN 0
            ELSE COUNT { (u)-[:PARTICIPATES_IN]->(:Conversation)<-[:PARTICIPATES_IN]-(actor) } END
        } AS user
        ORDER BY CASE WHEN u.id = $userId THEN 0 ELSE 1 END, u.name
        LIMIT $limit
      `, {
        userId,
        selfOnly: contactDiscovery.kind === 'self',
        contactEmail: contactDiscovery.kind === 'email' ? contactDiscovery.normalized : '',
        contactName: contactDiscovery.kind === 'name' ? contactDiscovery.normalized : '',
        limit: neo4j.int(limit),
        fallbackName: DEFAULT_PUBLIC_DISPLAY_NAME,
      }),
    ]);

    const keywordMessages = messagesResult.records.map(r => toJS(r.get('message')));
    const conversations = conversationsResult.records.map(r => toJS(r.get('conversation')));
    const contacts = contactsResult.records.map(r => toJS(r.get('user')));

    // For semantic/hybrid mode use the vector results when available; for
    // 'hybrid' specifically, fold in any keyword matches the vector search
    // missed (dedupe by conversationId+content), capped at `limit`.
    let messages = keywordMessages;
    if (semanticMessages) {
      if (mode === 'hybrid') {
        const seen = new Set<string>();
        const merged: unknown[] = [];
        for (const m of semanticMessages) {
          const mm = m as { conversationId?: string; content?: string };
          seen.add(`${mm.conversationId}::${mm.content}`);
          merged.push(m);
        }
        for (const m of keywordMessages) {
          const mm = m as { conversationId?: string; content?: string };
          const key = `${mm.conversationId}::${mm.content}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(m);
        }
        messages = merged.slice(0, limit);
      } else {
        messages = semanticMessages;
      }
    }

    res.json({ messages, conversations, contacts });
  } catch (error) {
    console.error('Error performing search:', error);
    res.status(500).json({ error: 'Search failed' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/users/by-email/:email - Look up user by exact email
router.get('/users/by-email/:email', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const discovery = classifyContactDiscoveryQuery(req.params.email);

  try {
    if (discovery.kind !== 'email') {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const result = await session.run(`
      MATCH (actor:User {id: $userId}), (u:User)
      WHERE toLower(u.email) = $email
        AND (u.id = actor.id OR coalesce(u.discoveryMode, 'name') <> 'hidden')
        AND NOT (actor)-[:BLOCKED]->(u)
        AND NOT (u)-[:BLOCKED]->(actor)
      RETURN u { .id,
        name: CASE WHEN u.name IS NULL OR trim(u.name) = '' OR u.name CONTAINS '@'
          THEN $fallbackName ELSE u.name END,
        .avatarUrl, .presenceStatus, .statusMessage, profileStatus: CASE WHEN u.profileStatusText IS NOT NULL OR u.profileStatusEmoji IS NOT NULL THEN { text: u.profileStatusText, emoji: u.profileStatusEmoji, updatedAt: u.profileStatusUpdatedAt } ELSE null END, .lastSeenAt, .isBot } AS user
      LIMIT 1
    `, {
      userId: req.user!.userId,
      email: discovery.normalized,
      fallbackName: DEFAULT_PUBLIC_DISPLAY_NAME,
    });

    if (result.records.length === 0) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const user = toJS(result.records[0].get('user'));
    res.json(user);
  } catch (error) {
    console.error('Error fetching user by email:', error);
    res.status(500).json({ error: 'Failed to fetch user' });
  } finally {
    await session.close();
  }
});

// PUT /api/chat/presence - Update own presence
router.put('/presence', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const { presenceStatus, statusMessage } = req.body;

  const validStatuses = ['available', 'away', 'busy', 'invisible', 'offline'];
  if (presenceStatus && !validStatuses.includes(presenceStatus)) {
    res.status(400).json({ error: 'Invalid presence status' });
    return;
  }

  try {
    const now = new Date().toISOString();
    const result = await session.run(`
      MATCH (u:User {id: $userId})
      SET u.presenceStatus = coalesce($presenceStatus, u.presenceStatus),
          u.statusMessage = $statusMessage,
          u.lastSeenAt = datetime($now),
          u.presenceUpdatedAt = datetime($now)
      RETURN u { .id, .presenceStatus, .statusMessage, .lastSeenAt } AS user
    `, { userId, presenceStatus, statusMessage: statusMessage ?? null, now });

    const user = toJS(result.records[0].get('user'));
    res.json(user);
  } catch (error) {
    console.error('Error updating presence:', error);
    res.status(500).json({ error: 'Failed to update presence' });
  } finally {
    await session.close();
  }
});

// ─── Block / unblock (OpenChat-46p) ─────────────────────────────────────────

// POST /api/chat/users/:id/block
router.post('/users/:id/block', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const myId = req.user!.userId;
  const targetId = req.params.id as string;

  if (myId === targetId) {
    res.status(400).json({ error: 'Cannot block yourself' });
    return;
  }

  try {
    const now = new Date().toISOString();
    await session.executeWrite(async (tx) => {
      await acquireContextAclLocks(tx, { userIds: [myId, targetId] });
      return await tx.run(`
        MATCH (me:User {id: $myId}), (target:User {id: $targetId})
        MERGE (me)-[r:BLOCKED]->(target)
        ON CREATE SET r.createdAt = datetime($now)
        WITH me, target
        OPTIONAL MATCH (connection:OpenChatConnection {pairKey: $pairKey})
        FOREACH (_ IN CASE WHEN connection IS NULL THEN [] ELSE [1] END |
          SET connection.state = 'removed', connection.updatedAt = datetime($now),
              connection.requestedBy = null, connection.requestedTo = null)
      `, { myId, targetId, now, pairKey: JSON.stringify([myId, targetId].sort()) });
    });
    res.status(201).json({ blocked: true, targetId });
  } catch (error) {
    console.error('Error blocking user:', error);
    res.status(500).json({ error: 'Failed to block user' });
  } finally {
    await session.close();
  }
});

// DELETE /api/chat/users/:id/block
router.delete('/users/:id/block', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const myId = req.user!.userId;
  const targetId = req.params.id as string;

  try {
    await session.executeWrite(async (tx) => {
      await acquireContextAclLocks(tx, { userIds: [myId, targetId] });
      return await tx.run(`
        MATCH (me:User {id: $myId})-[r:BLOCKED]->(target:User {id: $targetId})
        DELETE r
      `, { myId, targetId });
    });
    res.status(200).json({ blocked: false, targetId });
  } catch (error) {
    console.error('Error unblocking user:', error);
    res.status(500).json({ error: 'Failed to unblock user' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/blocks — returns list of users I have blocked
router.get('/blocks', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const myId = req.user!.userId;

  try {
    const result = await session.run(`
      MATCH (me:User {id: $myId})-[r:BLOCKED]->(target:User)
      RETURN target { .id, .name, .avatarUrl, .presenceStatus, .isBot } AS user, r.createdAt AS blockedAt
      ORDER BY r.createdAt DESC
    `, { myId });
    const blocks = result.records.map(r => ({
      user: toJS(r.get('user')),
      blockedAt: toJS(r.get('blockedAt')),
    }));
    res.json(blocks);
  } catch (error) {
    console.error('Error fetching blocks:', error);
    res.status(500).json({ error: 'Failed to fetch blocks' });
  } finally {
    await session.close();
  }
});

// ─── Forward message (OpenChat-hhc) ──────────────────────────────────────────

// POST /api/chat/messages/:id/forward
// Body: { toConversationId: string }
// Creates a new Message in the target conversation, copying content/attachments
// from the source and preserving the original sender via forwardedFrom* fields.
// The forward chain always points to the ORIGINAL sender (not the most recent
// forwarder), so forwarding a forwarded message keeps Alice's name visible.
router.post('/messages/:id/forward', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const sourceMessageId = req.params.id as string;
  const { toConversationId } = (req.body ?? {}) as { toConversationId?: string };

  if (!toConversationId || typeof toConversationId !== 'string') {
    res.status(400).json({ error: 'toConversationId is required' });
    return;
  }

  try {
    // 1. Load source message and verify caller is a participant in its conversation.
    const sourceResult = await session.run(`
      MATCH (m:Message {id: $sourceMessageId})
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: m.conversationId})
      MATCH (originalSender:User {id: m.senderId})
      RETURN m {
        .id, .content, .attachments, .conversationId,
        .forwardedFromMessageId, .forwardedFromSenderId, .forwardedFromSenderName
      } AS msg,
      originalSender { .id, .name, ${legacyEmailProjection('originalSender')} } AS sender
    `, { sourceMessageId, userId });

    if (sourceResult.records.length === 0) {
      res.status(404).json({ error: 'Message not found or not accessible' });
      return;
    }

    const sourceMsg = toJS(sourceResult.records[0].get('msg')) as Record<string, unknown>;
    const originalSender = toJS(sourceResult.records[0].get('sender')) as Record<string, string | undefined>;

    // 2. Verify caller participates in the target conversation.
    const targetCheck = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $toConversationId})
      WHERE NOT EXISTS {
        MATCH (other:User)-[:PARTICIPATES_IN]->(c)
        WHERE other.id <> u.id
          AND (
            EXISTS { MATCH (u)-[:BLOCKED]->(other) }
            OR EXISTS { MATCH (other)-[:BLOCKED]->(u) }
          )
      }
      RETURN c
    `, { userId, toConversationId });

    if (targetCheck.records.length === 0) {
      res.status(404).json({ error: 'Target conversation not found or not accessible' });
      return;
    }

    // 3. Resolve forwardedFrom* fields.
    // If the source was already a forward, propagate ITS original sender (not
    // the current sender). This keeps the forward chain pointing to Alice even
    // if Bob forwarded Alice's message and Carol then forwards Bob's forward.
    const forwardedFromMessageId = (sourceMsg.forwardedFromMessageId as string | null) ?? sourceMessageId;
    const forwardedFromSenderId = (sourceMsg.forwardedFromSenderId as string | null) ?? (originalSender.id as string);
    // Snapshot the display name at forward time from the current DB value.
    const forwardedFromSenderName =
      (sourceMsg.forwardedFromSenderName as string | null) ??
      (originalSender.name as string | null) ??
      'Unknown';

    // 4. Copy attachments (still references the same S3 objects — no re-upload).
    const attachmentsRaw = sourceMsg.attachments;
    let attachmentsJson: string | null = null;
    if (typeof attachmentsRaw === 'string' && attachmentsRaw) {
      attachmentsJson = attachmentsRaw; // already JSON string in DB
    } else if (Array.isArray(attachmentsRaw) && attachmentsRaw.length > 0) {
      attachmentsJson = JSON.stringify(attachmentsRaw);
    }

    const messageId = nanoid();
    const now = new Date().toISOString();
    const content = (sourceMsg.content as string) || '';
    let forwardedAttachments: { mimeType?: unknown; filename?: unknown }[] = [];
    try { forwardedAttachments = attachmentsJson ? (JSON.parse(attachmentsJson) as typeof forwardedAttachments) : []; } catch { forwardedAttachments = [{}]; }
    const preview = content || (attachmentsJson ? attachmentsPreview(forwardedAttachments) : '');

    // 5. Create the new message in the target conversation.
    const announcement = targetCheck.records[0].get('c')?.properties?.communityKind === 'announcements';
    const persist = (tx: Pick<ManagedTransaction,'run'>) => tx.run(`
      MATCH (c:Conversation {id: $toConversationId})
      MATCH (forwarder:User {id: $userId})
      CREATE (m:Message {
        id: $id,
        content: $content,
        senderId: $userId,
        conversationId: $toConversationId,
        messageType: 'text',
        createdAt: datetime($now),
        attachments: $attachmentsJson,
        forwardedFromMessageId: $forwardedFromMessageId,
        forwardedFromSenderId: $forwardedFromSenderId,
        forwardedFromSenderName: $forwardedFromSenderName
      })
      CREATE (m)-[:IN_CONVERSATION]->(c)
      CREATE (forwarder)-[:SENT]->(m)
      SET c.updatedAt = datetime($now),
          c.lastMessageAt = datetime($now),
          c.lastMessagePreview = left($preview, 100)
      WITH c, m, forwarder
      MATCH (p:User)-[:PARTICIPATES_IN]->(c)
      RETURN m { .*, sender: forwarder { .id, .name, .avatarUrl, ${legacyEmailProjection('forwarder')} } } AS message,
             collect(DISTINCT p.id) AS participantIds
    `, {
      id: messageId,
      content,
      userId,
      toConversationId,
      now,
      attachmentsJson,
      forwardedFromMessageId,
      forwardedFromSenderId,
      forwardedFromSenderName,
      preview,
    });
    const result = announcement ? await withConversationLock(toConversationId,async tx => {
      await assertCommunityPosting(tx,userId,toConversationId);
      if (!(await checkContextWriteAccess(tx,userId,toConversationId))) throw new InviteError('Target conversation not found',404);
      return persist(tx);
    },[userId]) : await persist(session);

    const raw = toJS(result.records[0].get('message')) as Record<string, unknown>;
    const participantIds = result.records[0].get('participantIds') as string[];
    // Parse attachments JSON string back to array for the response.
    if (raw && typeof raw.attachments === 'string') {
      try { raw.attachments = JSON.parse(raw.attachments as string); } catch { /* leave */ }
    }

    // 6. Publish to the target conversation's current participants.
    const io = req.app.get('io') as IOServer | undefined;
    if (io) {
      await publishConversationEvent(io, toConversationId, 'message:new', raw);
    }
    dispatchMessageEvent(raw, participantIds);

    res.status(201).json(raw);
  } catch (error) {
    if (error instanceof CommunityError || error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error forwarding message:', error);
    res.status(500).json({ error: 'Failed to forward message' });
  } finally {
    await session.close();
  }
});

// ─── Reports (OpenChat-wgl) ──────────────────────────────────────────────────

// POST /api/chat/reports
router.post('/reports', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const reporterId = req.user!.userId;
  const { targetType, targetId, reason, freeform } = (req.body ?? {}) as {
    targetType?: string;
    targetId?: string;
    reason?: string;
    freeform?: string;
  };

  if (!targetType || !['message', 'user'].includes(targetType)) {
    res.status(400).json({ error: 'targetType must be "message" or "user"' });
    return;
  }
  if (!targetId || typeof targetId !== 'string') {
    res.status(400).json({ error: 'targetId is required' });
    return;
  }

  try {
    const now = new Date().toISOString();
    const reportId = nanoid();

    await session.run(`
      CREATE (r:Report {
        id: $id,
        reporterId: $reporterId,
        targetType: $targetType,
        targetId: $targetId,
        reason: $reason,
        freeform: $freeform,
        createdAt: datetime($now),
        status: 'open'
      })
    `, {
      id: reportId,
      reporterId,
      targetType,
      targetId,
      reason: reason ?? null,
      freeform: freeform ?? null,
      now,
    });

    // Post to Slack webhook if configured — fire-and-forget, never error the caller.
    const webhookUrl = process.env.REPORT_SLACK_WEBHOOK_URL;
    if (webhookUrl) {
      const payload = {
        text: `*New ${targetType} report* (id: ${reportId})`,
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `*New ${targetType} report*\nReporter: \`${reporterId}\`\nTarget: \`${targetId}\`\nReason: ${reason ?? '—'}\nFreeform: ${freeform ?? '—'}`,
            },
          },
        ],
      };
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch((err) => {
        console.warn('[reports] Slack webhook failed:', err);
      });
    } else {
      console.log(`[reports] New report ${reportId}: ${targetType} ${targetId} by ${reporterId}`);
    }

    res.status(201).json({ id: reportId });
  } catch (error) {
    console.error('Error creating report:', error);
    res.status(500).json({ error: 'Failed to create report' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/reports/mine — user's own past reports
router.get('/reports/mine', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const reporterId = req.user!.userId;

  try {
    const result = await session.run(`
      MATCH (r:Report {reporterId: $reporterId})
      RETURN r { .id, .targetType, .targetId, .reason, .freeform, .createdAt, .status } AS report
      ORDER BY r.createdAt DESC
    `, { reporterId });
    const reports = result.records.map(r => toJS(r.get('report')));
    res.json(reports);
  } catch (error) {
    console.error('Error fetching reports:', error);
    res.status(500).json({ error: 'Failed to fetch reports' });
  } finally {
    await session.close();
  }
});

// ─── AI disclosure (OpenChat-ds3) ────────────────────────────────────────────

// GET /api/chat/ai-disclosure-status
router.get('/ai-disclosure-status', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;

  try {
    const result = await session.run(`
      MATCH (u:User {id: $userId})
      RETURN u.aiDisclosureAcceptedAt AS acceptedAt
    `, { userId });

    if (result.records.length === 0) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const raw = result.records[0].get('acceptedAt');
    const acceptedAt = raw ? toJS(raw) : null;
    res.json({ acceptedAt });
  } catch (error) {
    console.error('Error fetching AI disclosure status:', error);
    res.status(500).json({ error: 'Failed to fetch disclosure status' });
  } finally {
    await session.close();
  }
});

// POST /api/chat/ai-disclosure-accept
router.post('/ai-disclosure-accept', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;

  try {
    const now = new Date().toISOString();
    await session.run(`
      MATCH (u:User {id: $userId})
      SET u.aiDisclosureAcceptedAt = datetime($now)
    `, { userId, now });
    res.json({ acceptedAt: now });
  } catch (error) {
    console.error('Error accepting AI disclosure:', error);
    res.status(500).json({ error: 'Failed to accept disclosure' });
  } finally {
    await session.close();
  }
});

// ─── Edit / Delete messages (OpenChat-q9h) ───────────────────────────────────

// PATCH /api/chat/messages/:id — edit own message (owner-only)
router.patch('/messages/:id', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const messageId = req.params.id as string;
  const { content, sendAs: requestedSendAs } = req.body as { content?: string; sendAs?: unknown };
  // Who is editing, from the auth path only (services/agentSender).
  const editedBy = agentSenderFor(req);
  if (!editedBy && requestedSendAs !== undefined) {
    res.status(400).json({ error: 'sendAs is only for messages an agent sends', code: 'send_as_human' });
    return;
  }

  if (!content || typeof content !== 'string' || !content.trim()) {
    res.status(400).json({ error: 'content is required' });
    return;
  }

  try {
    // Verify ownership and get conversationId
    const check = await session.run(`
      MATCH (m:Message {id: $messageId})
      WHERE m.senderId = $userId AND m.deletedAt IS NULL
      MATCH (c:Conversation {id:m.conversationId})
      RETURN m.conversationId AS conversationId,c.communityKind AS communityKind,m.sentByKind AS sentByKind
    `, { messageId, userId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Message not found or not yours' });
      return;
    }

    const conversationId = check.records[0].get('conversationId') as string;
    const now = new Date().toISOString();
    let editMode: SendAsMode | null = null;
    if (editedBy) {
      try { editMode = resolveSendAs(await effectivePolicy(session, userId, editedBy), requestedSendAs); }
      catch (error) {
        if (error instanceof SendAsError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
        throw error;
      }
    }
    // A label is never removed, so editing a labelled message 'as me' is refused, not silently kept labelled.
    if (editMode === 'me' && check.records[0].get('sentByKind')) {
      res.status(409).json({ error: 'This message is already labelled as sent by your agent, and labels are never removed.', code: 'send_as_conflict' });
      return;
    }
    const editStamp = editMode === 'agent' ? editedBy : null;

    const persist = (tx: Pick<ManagedTransaction,'run'>) => tx.run(`
      MATCH (m:Message {id: $messageId})
      MATCH (sender:User {id: m.senderId})
      SET m.content = $content, m.editedAt = datetime($now)
      // An agent's edit as agent labels the message even if a person wrote it;
      // nobody's edit ever clears a label (auth path + owner policy only).
      FOREACH (_ IN CASE WHEN $sentByKind IS NULL THEN [] ELSE [1] END |
        SET m.sentByKind = $sentByKind, m.sentByVia = $sentByVia, m.sentByAgentName = $sentByAgentName)
      FOREACH (_ IN CASE WHEN $auditVia IS NULL THEN [] ELSE [1] END |
        CREATE (:AgentSendAudit {id: $auditId, ownerId: m.senderId, messageId: m.id, conversationId: m.conversationId,
          via: $auditVia, agentName: $auditAgentName, keyId: $auditKeyId,
          // What recipients see after the edit: a label is never removed.
          sendAs: CASE WHEN m.sentByKind IS NULL THEN 'me' ELSE 'agent' END, action: 'edit', at: datetime($now)}))
      RETURN m { .*, sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} } } AS message
    `, {
      messageId, content: content.trim(), now,
      sentByKind: editStamp?.kind ?? null, sentByVia: editStamp?.via ?? null, sentByAgentName: editStamp?.agentName ?? null,
      auditVia: editedBy?.via ?? null, auditAgentName: editedBy?.agentName ?? null, auditKeyId: editedBy?.keyId ?? null,
      auditId: editedBy ? nanoid() : null,
    });
    const result = check.records[0].get('communityKind') === 'announcements' ? await withConversationLock(conversationId,async tx => {
      await assertCommunityPosting(tx,userId,conversationId);
      if (!await checkContextWriteAccess(tx,userId,conversationId,req.agentKeyId,req.agentScopes)) throw new CommunityError(403,'You cannot edit this announcement');
      return persist(tx);
    },[userId]) : await persist(session);

    const message = toJS(result.records[0].get('message'));

    // Broadcast to all conversation participants
    const io = req.app.get('io') as IOServer | undefined;
    await publishConversationEvent(io, conversationId, 'message:updated', message);

    res.json(message);
  } catch (error) {
    if (error instanceof CommunityError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error editing message:', error);
    res.status(500).json({ error: 'Failed to edit message' });
  } finally {
    await session.close();
  }
});

// DELETE /api/chat/messages/:id — soft-delete own message (owner-only)
router.delete('/messages/:id', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const messageId = req.params.id as string;

  try {
    // Verify ownership
    const check = await session.run(`
      MATCH (m:Message {id: $messageId})
      WHERE m.senderId = $userId
      MATCH (c:Conversation {id:m.conversationId})
      RETURN m.conversationId AS conversationId,c.communityKind AS communityKind
    `, { messageId, userId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Message not found or not yours' });
      return;
    }

    const conversationId = check.records[0].get('conversationId') as string;
    const now = new Date().toISOString();

    const persist = (tx: Pick<ManagedTransaction,'run'>) => tx.run(`
      MATCH (m:Message {id: $messageId})
      MATCH (sender:User {id: m.senderId})
      SET m.content = 'Message deleted',
          m.deletedAt = datetime($now),
          m.attachments = null
      RETURN m { .*, sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} } } AS message
    `, { messageId, now });
    const result = check.records[0].get('communityKind') === 'announcements' ? await withConversationLock(conversationId,async tx => {
      await assertCommunityPosting(tx,userId,conversationId);
      if (!await checkContextWriteAccess(tx,userId,conversationId,req.agentKeyId,req.agentScopes)) throw new CommunityError(403,'You cannot change this announcement');
      return persist(tx);
    },[userId]) : await persist(session);

    const message = toJS(result.records[0].get('message'));

    // Reply-tag withdrawal: a reply-tag Thought hangs off the PARENT message,
    // so deleting the parent is not how you untag it — deleting the REPLY that
    // carried the hashtag is. `viaMessageId` is that reply, so drop any Thought
    // this message produced by reply-tagging. Inline-tag Thoughts are left
    // alone: their source message is soft-deleted, not the tagging act.
    const removed = await session.run(
      `
      MATCH (t:Thought {viaMessageId: $messageId, captureMethod: 'reply-tag'})
      WITH t, t.id AS thoughtId, t.userId AS ownerId
      DETACH DELETE t
      RETURN thoughtId, ownerId
      `,
      { messageId }
    );
    const removedThoughts = removed.records.map((r) => ({
      id: r.get('thoughtId') as string,
      ownerId: r.get('ownerId') as string,
    }));

    const io = req.app.get('io') as IOServer | undefined;
    await publishConversationEvent(io, conversationId, 'message:updated', message);
    if (io) {
      for (const t of removedThoughts) {
        await publishConversationEvent(io, conversationId, 'thought:unshared', {
          conversationId,
          thoughtId: t.id,
        });
        io.to(`user:${t.ownerId}`).emit('thought:deleted', { thoughtId: t.id });
      }
    }

    res.json(message);
  } catch (error) {
    if (error instanceof CommunityError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error deleting message:', error);
    res.status(500).json({ error: 'Failed to delete message' });
  } finally {
    await session.close();
  }
});

// ─── Reactions (OpenChat-7bd) ─────────────────────────────────────────────────

// Reaction kinds (openchat-reaction-kind). A "kind" tags a reaction with
// semantic meaning beyond the raw emoji. 'filed' is the first kind: a bot's
// filed-receipt whose `href` links to the knowledge-base page it created.
// Plain reactions have no kind (kind = null) and stay fully backward compatible.
const ALLOWED_KINDS = ['filed'];

// Helper: aggregate reactions on a message for the requesting user.
// Kind reactions (kind != null) carry an optional `href` and are grouped
// separately from plain reactions with the same emoji so clients can render
// them distinctly (e.g. a tappable filed badge).
async function getReactionSummary(
  session: Pick<ManagedTransaction,'run'>,
  messageId: string,
  userId: string
): Promise<Array<{ emoji: string; count: number; byMe: boolean; kind?: string; href?: string }>> {
  const result = await session.run(`
    MATCH (u:User)-[r:REACTED]->(m:Message {id: $messageId})
    WITH r.emoji AS emoji, r.kind AS kind, r.href AS href, count(*) AS cnt, collect(u.id) AS reactors
    RETURN emoji, kind, href, cnt, $userId IN reactors AS byMe
    ORDER BY kind, emoji
  `, { messageId, userId });
  return result.records.map(rec => {
    const kind = rec.get('kind') as string | null;
    const href = rec.get('href') as string | null;
    return {
      emoji: rec.get('emoji') as string,
      count: (rec.get('cnt') as { toNumber: () => number }).toNumber?.() ?? Number(rec.get('cnt')),
      byMe: rec.get('byMe') as boolean,
      ...(kind ? { kind } : {}),
      ...(href ? { href } : {}),
    };
  });
}

// POST /api/chat/messages/:id/reactions — add reaction (idempotent)
// Uses resolveActor (not requireAuth) so agent-key (oc_) callers — e.g. a bot
// filing a KB receipt — may react, not just JWT-authenticated humans
// (openchat-reaction-kind).
router.post('/messages/:id/reactions', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const messageId = req.params.id as string;
  const { emoji, kind, href } = req.body as { emoji?: string; kind?: string; href?: string };

  // Emoji allowlist for plain human reactions. Kind reactions (e.g. a filed
  // receipt) may use a filing glyph outside this set.
  const ALLOWED_EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
  const ALLOWED_KIND_EMOJI = ['🗂️', '📁', '📎', '✅'];

  // Validate kind first: only allowlisted kinds are accepted.
  if (kind !== undefined && kind !== null) {
    if (!ALLOWED_KINDS.includes(kind)) {
      res.status(400).json({ error: `kind must be one of: ${ALLOWED_KINDS.join(', ')}` });
      return;
    }
    // 'filed' receipts must link to the page they created.
    if (kind === 'filed') {
      if (!href || !/^https?:\/\/.+/i.test(href)) {
        res.status(400).json({ error: "kind 'filed' requires an http(s) href" });
        return;
      }
    }
  }

  const isKindReaction = kind !== undefined && kind !== null;
  const emojiAllowed = isKindReaction
    ? ALLOWED_KIND_EMOJI.includes(emoji ?? '')
    : ALLOWED_EMOJI.includes(emoji ?? '');
  if (!emoji || !emojiAllowed) {
    const list = isKindReaction ? ALLOWED_KIND_EMOJI : ALLOWED_EMOJI;
    res.status(400).json({ error: `emoji must be one of: ${list.join(' ')}` });
    return;
  }

  try {
    // Verify user is participant in the conversation containing this message
    const check = await session.run(`
      MATCH (m:Message {id: $messageId})
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: m.conversationId})
      RETURN m.conversationId AS conversationId,c.communityKind AS communityKind
    `, { messageId, userId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Message not found or not accessible' });
      return;
    }

    const conversationId = check.records[0].get('conversationId') as string;
    const now = new Date().toISOString();

    const announcement=check.records[0].get('communityKind') === 'announcements';
    const mutate=async (tx: Pick<ManagedTransaction,'run'>) => {
      if (announcement && !(await checkContextReadAccess(tx,userId,conversationId))) throw new InviteError('Message not found or not accessible',404);
    if (isKindReaction) {
      await tx.run(`
        MATCH (u:User {id: $userId}), (m:Message {id: $messageId})
        MERGE (u)-[r:REACTED {emoji: $emoji, kind: $kind}]->(m)
        ON CREATE SET r.createdAt = datetime($now)
        SET r.href = $href
      `, { userId, messageId, emoji, now, kind, href: href ?? null });
    } else {
      await tx.run(`
        MATCH (u:User {id: $userId}), (m:Message {id: $messageId})
        OPTIONAL MATCH (u)-[existing:REACTED {emoji: $emoji}]->(m)
        WHERE existing.kind IS NULL
        WITH u, m, existing
        FOREACH (_ IN CASE WHEN existing IS NULL THEN [1] ELSE [] END |
          CREATE (u)-[:REACTED {emoji: $emoji, createdAt: datetime($now)}]->(m)
        )
      `, { userId, messageId, emoji, now });
    }

    return getReactionSummary(tx, messageId, userId);

    };
    const reactions=announcement?await withConversationLock(conversationId,mutate,[userId]):await mutate(session);

    const io = req.app.get('io') as IOServer | undefined;
    const payload = { messageId, conversationId, reactions };
    await publishConversationEvent(io, conversationId, 'message:reactions-updated', payload);

    res.status(201).json({ reactions });
  } catch (error) {
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error adding reaction:', error);
    res.status(500).json({ error: 'Failed to add reaction' });
  } finally {
    await session.close();
  }
});

// DELETE /api/chat/messages/:id/reactions/:emoji — remove own reaction.
// Optional ?kind= query param removes a kind edge (e.g. a filed receipt);
// omitting it removes the plain (kind-less) reaction. Uses resolveActor so
// agent-key callers can remove their own reactions too (openchat-reaction-kind).
router.delete('/messages/:id/reactions/:emoji', resolveActor, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const messageId = req.params.id as string;
  const emoji = decodeURIComponent(req.params.emoji as string);
  const kindParam = req.query.kind;
  const kind = typeof kindParam === 'string' && kindParam.length > 0 ? kindParam : null;

  try {
    // Verify access
    const check = await session.run(`
      MATCH (m:Message {id: $messageId})
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: m.conversationId})
      RETURN m.conversationId AS conversationId,c.communityKind AS communityKind
    `, { messageId, userId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Message not found or not accessible' });
      return;
    }

    const conversationId = check.records[0].get('conversationId') as string;

    const announcement=check.records[0].get('communityKind') === 'announcements';
    const mutate=async (tx: Pick<ManagedTransaction,'run'>) => {
      if (announcement && !(await checkContextReadAccess(tx,userId,conversationId))) throw new InviteError('Message not found or not accessible',404);
    // Match on kind too: null kind removes only the plain reaction; a supplied
    // kind removes that specific kind edge, leaving any plain reaction intact.
    await tx.run(`
      MATCH (u:User {id: $userId})-[r:REACTED {emoji: $emoji}]->(m:Message {id: $messageId})
      WHERE r.kind = $kind OR (r.kind IS NULL AND $kind IS NULL)
      DELETE r
    `, { userId, messageId, emoji, kind });

    return getReactionSummary(tx, messageId, userId);

    };
    const reactions=announcement?await withConversationLock(conversationId,mutate,[userId]):await mutate(session);

    const io = req.app.get('io') as IOServer | undefined;
    const payload = { messageId, conversationId, reactions };
    await publishConversationEvent(io, conversationId, 'message:reactions-updated', payload);

    res.json({ reactions });
  } catch (error) {
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error removing reaction:', error);
    res.status(500).json({ error: 'Failed to remove reaction' });
  } finally {
    await session.close();
  }
});

// ─── Attachments (OpenChat-6bg) ──────────────────────────────────────────────

// Photos per message (OpenChat-wpmb); the mobile picker uses the same cap.
const MAX_ATTACHMENTS_PER_MESSAGE = 10;

/** Conversation-list preview for a caption-less photo message. */
function photoPreview(count: number): string {
  return count > 1 ? `${count} photos` : 'Photo';
}

/**
 * Conversation-list preview for a caption-less attachment message, covering
 * voice notes, photos, and general files (OpenChat-85q.1). Mirrors the
 * mime-type based branching the client uses to pick a render for each
 * attachment, so the preview text matches what the bubble actually shows.
 */
function attachmentsPreview(attachments: { mimeType?: unknown; filename?: unknown }[]): string {
  const isAudio = (a: { mimeType?: unknown }) => typeof a.mimeType === 'string' && a.mimeType.startsWith('audio/');
  const isImage = (a: { mimeType?: unknown }) => typeof a.mimeType === 'string' && a.mimeType.startsWith('image/');
  if (attachments.some(isAudio)) return 'Voice note';
  const nonImageFiles = attachments.filter((a) => !isImage(a));
  if (nonImageFiles.length > 0) {
    if (attachments.length === 1) {
      const name = typeof nonImageFiles[0]?.filename === 'string' && nonImageFiles[0].filename
        ? nonImageFiles[0].filename as string
        : 'File';
      return `File: ${name}`;
    }
    return `${attachments.length} files`;
  }
  return photoPreview(attachments.length);
}

// Image MIME types allowed for upload (OpenChat-6bg).
const IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
]);

// Audio MIME types allowed for voice messages (OpenChat-xxc).
const AUDIO_MIME_TYPES = new Set([
  'audio/m4a',
  'audio/mp4',
  'audio/aac',
  'audio/mpeg',
  'audio/wav',
  'audio/x-m4a',
  'audio/webm',
]);

// Document/file MIME types allowed for general file attachments (OpenChat-85q.1).
// This is an allowlist, not a blocklist, so executables/scripts (.exe, .sh,
// .bat, .app, etc.) are excluded by construction — don't add them here.
const DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword', // .doc
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/vnd.ms-excel', // .xls
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'application/vnd.ms-powerpoint', // .ppt
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'text/csv',
  'text/plain',
  'application/rtf',
  'application/zip',
  'application/x-zip-compressed',
]);

const ALLOWED_MIME_TYPES = new Set([...IMAGE_MIME_TYPES, ...AUDIO_MIME_TYPES, ...DOCUMENT_MIME_TYPES]);

const MAX_IMAGE_SIZE_BYTES = 20 * 1024 * 1024;  // 20 MB for images
const MAX_AUDIO_SIZE_BYTES = 10 * 1024 * 1024;  // 10 MB for audio
// Documents (PDF, docx, etc.) are typically larger than photos/voice notes but
// we still cap them well below the spec's suggested 100MB ceiling, which was
// sized for the (out-of-scope-here) video case. 50MB comfortably covers large
// PDFs/decks/archives without inviting multi-hundred-MB uploads through the
// chat composer.
const MAX_DOCUMENT_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB for documents/files

// POST /api/chat/attachments/presign
// Body: { filename: string, mimeType: string, sizeBytes: number }
// Returns: { putUrl, getUrl, key }
router.post('/attachments/presign', requireAuth, async (req: Request, res: Response) => {
  const bucket = process.env.S3_BUCKET;
  if (!bucket) {
    res.status(503).json({ error: 'File uploads are not configured on this server' });
    return;
  }

  const { filename, mimeType, sizeBytes } = req.body as {
    filename?: string;
    mimeType?: string;
    sizeBytes?: number;
  };

  if (!filename || typeof filename !== 'string') {
    res.status(400).json({ error: 'filename is required' });
    return;
  }
  if (!mimeType || !ALLOWED_MIME_TYPES.has(mimeType)) {
    res.status(400).json({
      error: `mimeType must be one of: ${[...ALLOWED_MIME_TYPES].join(', ')}`,
    });
    return;
  }

  const maxSize = AUDIO_MIME_TYPES.has(mimeType)
    ? MAX_AUDIO_SIZE_BYTES
    : DOCUMENT_MIME_TYPES.has(mimeType)
      ? MAX_DOCUMENT_SIZE_BYTES
      : MAX_IMAGE_SIZE_BYTES;

  if (typeof sizeBytes !== 'number' || sizeBytes <= 0 || sizeBytes > maxSize) {
    res.status(400).json({ error: `sizeBytes must be between 1 and ${maxSize}` });
    return;
  }

  // Build a storage key: attachments/<userId>/<nanoid>/<sanitised filename>
  // For audio, standardise the extension so GCS serves the correct Content-Type.
  const userId = req.user!.userId;
  const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  const audioSuffix = AUDIO_MIME_TYPES.has(mimeType) ? 'voice.m4a' : safeFilename;
  const key = `attachments/${userId}/${nanoid()}/${AUDIO_MIME_TYPES.has(mimeType) ? audioSuffix : safeFilename}`;

  try {
    const s3 = getS3();
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: mimeType,
      ContentLength: sizeBytes,
    });
    const putUrl = await getSignedUrl(s3, command, { expiresIn: 300 }); // 5 minutes

    // Public GET URL (bucket is public-read)
    const endpoint = process.env.S3_ENDPOINT || 'https://storage.googleapis.com';
    const getUrl = `${endpoint}/${bucket}/${key}`;

    res.json({ putUrl, getUrl, key });
  } catch (err) {
    console.error('[attachments] presign error:', err);
    res.status(500).json({ error: 'Failed to generate upload URL' });
  }
});

// ─── Reconnect catch-up (OpenChat-qz0) ──────────────────────────────────────
//
// GET /api/chat/messages/since?since=<ISO>&limit=500
//
// Returns all messages across every conversation the requester participates in
// where createdAt > since, ordered chronologically. Used by the mobile app to
// recover missed messages after a socket reconnect.
//
// Hard cap at 500 messages. Anything beyond that is unusual — if we hit the
// cap we log a warning server-side so the operator knows a client has a large
// gap. The client should fall back to a full refreshConversations() when the
// cap is hit (the response includes a `truncated: true` flag).
//
// NOTE: No message retention window is enforced today. If one is added in the
// future, callers whose `since` pre-dates it should receive the oldest
// available messages (i.e. NOT an error) and a `retention_truncated: true`
// flag so the client knows a full re-fetch is advisable.
//
// Uses the message_createdAt range index (see migration comment below).
// If the index doesn't exist yet the query will still work via a full scan,
// just more slowly. The index is created idempotently at server startup via
// db.ts — see ensureMessageCreatedAtIndex() below — or can be run manually:
//   CREATE RANGE INDEX message_createdAt FOR (m:Message) ON (m.createdAt)
router.get('/messages/since', resolveActor, async (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const sinceRaw = req.query.since as string | undefined;

  if (!sinceRaw || typeof sinceRaw !== 'string') {
    res.status(400).json({ error: 'since (ISO timestamp) is required' });
    return;
  }

  // Validate it's a parseable ISO date.
  const sinceDate = new Date(sinceRaw);
  if (isNaN(sinceDate.getTime())) {
    res.status(400).json({ error: 'since must be a valid ISO timestamp' });
    return;
  }

  const HARD_CAP = 500;

  const session = getDriver().session();
  try {
    const result = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)<-[:IN_CONVERSATION]-(m:Message)
      WHERE m.createdAt > datetime($since)
        AND m.deletedAt IS NULL
      MATCH (sender:User {id: m.senderId})
      CALL {
        WITH m
        OPTIONAL MATCH (reactor:User)-[r:REACTED]->(m)
        WITH r.emoji AS emoji, r.kind AS kind, r.href AS href, count(*) AS cnt, collect(reactor.id) AS reactors
        WHERE emoji IS NOT NULL
        RETURN collect({ emoji: emoji, count: cnt, byMe: $userId IN reactors, kind: kind, href: href }) AS reactions
      }
      RETURN m { .*, sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} }, reactions: reactions } AS message
      ORDER BY m.createdAt ASC
      LIMIT $cap
    `, {
      userId,
      since: sinceRaw,
      cap: neo4j.int(HARD_CAP + 1), // fetch one extra to detect truncation
    });

    const rawMessages = result.records.map(r => {
      const msg = toJS(r.get('message')) as Record<string, unknown>;
      if (msg && typeof msg.attachments === 'string') {
        try { msg.attachments = JSON.parse(msg.attachments as string); } catch { /* leave as string */ }
      }
      return msg;
    });

    const truncated = rawMessages.length > HARD_CAP;
    const messages = truncated ? rawMessages.slice(0, HARD_CAP) : rawMessages;

    if (truncated) {
      console.warn(`[messages/since] userId=${userId} hit the ${HARD_CAP}-message cap (since=${sinceRaw}). Client should do a full refresh.`);
    }

    res.json({ messages, truncated });
  } catch (error) {
    console.error('Error fetching messages since:', error);
    res.status(500).json({ error: 'Failed to fetch messages' });
  } finally {
    await session.close();
  }
});

// ── Group Invite Routes (OpenChat-240) ──────────────────────────────────────

// POST /api/chat/conversations/:id/invites — owner-only, create or return active invite
router.post('/conversations/:id/invites', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const requestOrigin = chatOriginForRequestHost(req.get('host'));
  const userId = req.user!.userId;
  const convId = req.params.id as string;
  const { expiresInDays = 7, maxUses = 50 } = req.body as { expiresInDays?: number; maxUses?: number };

  try {
    // Verify caller is owner of a group
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $convId})
      RETURN c.type AS type, rel.role AS role, c.unlinkedGroupId AS managedGroupId
    `, { userId, convId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    // A managed chat's invite link is the Unlinked group's join link (switch on), or refused.
    if (check.records[0].get('managedGroupId')) { await answerManagedGroupChange(session, res, { groupId: check.records[0].get('managedGroupId'), action: 'join_link', actorUserId: userId }); return; }
    const role = check.records[0].get('role');
    const type = check.records[0].get('type');
    if (type !== 'group') {
      res.status(400).json({ error: 'Invites are only for group conversations' });
      return;
    }
    if (role !== 'owner') {
      res.status(403).json({ error: 'Only the group owner can create invites' });
      return;
    }

    // Check for an existing active non-expired invite from this owner
    const outcome = await withConversationLock(convId, async tx => {
      await assertConversationMutation(tx,convId,userId,true);
      const existing = await tx.run(`
        MATCH (c:Conversation {id: $convId})-[:HAS_INVITE]->(inv:GroupInvite {createdBy: $userId})
        WHERE inv.revokedAt IS NULL
          AND datetime(inv.expiresAt) > datetime()
          AND inv.usesLeft > 0
        RETURN inv
        ORDER BY inv.createdAt DESC
        LIMIT 1
      `, { convId, userId });

      if (existing.records.length > 0) {
        const inv = toJS(existing.records[0].get('inv').properties) as Record<string, unknown>;
        const token = inv.token as string;
        return { status:200, body:{
          token,
          url: `${requestOrigin}/i/${token}`,
          expiresAt: inv.expiresAt,
          usesLeft: inv.usesLeft,
        }};
      }

      // Create new invite
      const token = nanoid(32);
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString();

      const mutation = await tx.run(`
        MATCH (c:Conversation {id: $convId}) WHERE c.unlinkedGroupId IS NULL
        CREATE (inv:GroupInvite {
          token: $token,
          conversationId: $convId,
          createdBy: $userId,
          createdAt: datetime($now),
          expiresAt: datetime($expiresAt),
          usesLeft: $maxUses
        })
        CREATE (c)-[:HAS_INVITE]->(inv)
        RETURN inv.token AS token
      `, { convId, token, userId, now, expiresAt, maxUses: neo4j.int(maxUses) });

      if (!mutation.records.length) throw new InviteError('Invite creation rejected',409);
      return { status:201, body:{
        token,
        url: `${requestOrigin}/i/${token}`,
        expiresAt,
        usesLeft: maxUses,
      }};
    });
    res.status(outcome.status).json(outcome.body);
  } catch (error) {
    if (error instanceof InviteError) { res.status(error.status).json({error:error.message}); return; }
    console.error('Error creating invite:', error);
    res.status(500).json({ error: 'Failed to create invite' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/conversations/:id/invites — owner-only, list active invites
router.get('/conversations/:id/invites', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const requestOrigin = chatOriginForRequestHost(req.get('host'));
  const userId = req.user!.userId;
  const convId = req.params.id as string;

  try {
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $convId})
      RETURN rel.role AS role
    `, { userId, convId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    if (check.records[0].get('role') !== 'owner') {
      res.status(403).json({ error: 'Only the group owner can list invites' });
      return;
    }

    const result = await session.run(`
      MATCH (c:Conversation {id: $convId})-[:HAS_INVITE]->(inv:GroupInvite)
      WHERE inv.revokedAt IS NULL AND datetime(inv.expiresAt) > datetime()
      RETURN inv
      ORDER BY inv.createdAt DESC
    `, { convId });

    const invites = result.records.map(r => {
      const props = toJS(r.get('inv').properties) as Record<string, unknown>;
      return {
        token: props.token,
        url: `${requestOrigin}/i/${props.token}`,
        expiresAt: props.expiresAt,
        usesLeft: props.usesLeft,
        createdAt: props.createdAt,
      };
    });

    res.json(invites);
  } catch (error) {
    console.error('Error listing invites:', error);
    res.status(500).json({ error: 'Failed to list invites' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/invites/:token — any user (public), preview invite
router.get('/invites/:token', async (req: Request, res: Response) => {
  const session = getDriver().session();
  const token = req.params.token as string;

  try {
    const preview = await resolveInvitePreview(session, token);
    res.json(preview);
  } catch (error: any) {
    if (error instanceof InviteError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Error fetching invite:', error);
    res.status(500).json({ error: 'Failed to fetch invite' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/invites/:token/status — authed user, check invite status
router.get('/invites/:token/status', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const token = req.params.token as string;
  const userId = req.user!.userId;

  try {
    // 1. Resolve membership first
    const memberResult = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)-[:HAS_INVITE]->(inv:GroupInvite {token: $token})
      RETURN c.id AS conversationId
    `, { userId, token });

    if (memberResult.records.length > 0) {
      res.json({ status: 'member', conversationId: memberResult.records[0].get('conversationId') });
      return;
    }

    // 2. Resolve preview
    const preview = await resolveInvitePreview(session, token);
    res.json({ status: 'joinable', preview });
  } catch (error: any) {
    if (error instanceof InviteError) {
      res.json({ status: 'unavailable', reason: error.message });
      return;
    }
    console.error('Error fetching invite status:', error);
    res.status(500).json({ error: 'Failed to fetch invite status' });
  } finally {
    await session.close();
  }
});

// POST /api/chat/invites/:token/accept — any authed user, join via invite
router.post('/invites/:token/accept', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const token = req.params.token as string;

  try {
    const { conversationId, newlyJoined } = await acceptInviteTransaction(session, userId, token);

    await withConversationLock(conversationId, async tx => {
      await assertConversationMutation(tx,conversationId,userId,false,true);
      const conversation = await loadConversation(tx, conversationId);
      const io = req.app.get('io') as IOServer | undefined;
      if (io && conversation && newlyJoined) {
        if (!await joinUserSocketsToConversation(io, userId, conversationId, tx)) throw new InviteError('Conversation not found',404);
        const participants = (conversation.participants as Array<{ user?: { id?: string } }>) || [];
        const seen = new Set<string>();
        for (const p of participants) {
          const pid = p?.user?.id;
          if (!pid || seen.has(pid)) continue;
          seen.add(pid);
          io.to(`user:${pid}`).emit('participant:added', {
            conversationId,
            conversation,
            userId,
          });
        }
      }

      if (!res.headersSent) res.json({ conversationId, conversation });
    });
  } catch (error: any) {
    if (res.headersSent) return;
    if (error instanceof InviteError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Error accepting invite:', error);
    res.status(500).json({ error: 'Failed to accept invite' });
  } finally {
    await session.close();
  }
});

// DELETE /api/chat/conversations/:id/invites/:token — owner-only, revoke invite
router.delete('/conversations/:id/invites/:token', requireAuth, async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.user!.userId;
  const convId = req.params.id as string;
  const token = req.params.token as string;

  try {
    const check = await session.run(`
      MATCH (u:User {id: $userId})-[rel:PARTICIPATES_IN]->(c:Conversation {id: $convId})
      RETURN rel.role AS role
    `, { userId, convId });

    if (check.records.length === 0) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }
    if (check.records[0].get('role') !== 'owner') {
      res.status(403).json({ error: 'Only the group owner can revoke invites' });
      return;
    }

    const result = await session.run(`
      MATCH (c:Conversation {id: $convId})-[:HAS_INVITE]->(inv:GroupInvite {token: $token})
      SET inv.revokedAt = datetime($now)
      RETURN inv
    `, { convId, token, now: new Date().toISOString() });

    if (result.records.length === 0) {
      res.status(404).json({ error: 'Invite not found' });
      return;
    }

    res.json({ ok: true });
  } catch (error) {
    console.error('Error revoking invite:', error);
    res.status(500).json({ error: 'Failed to revoke invite' });
  } finally {
    await session.close();
  }
});

// GET /api/chat/public-users/:userId — public person projection
router.get('/public-users/:userId', async (req: Request, res: Response) => {
  const session = getDriver().session();
  const userId = req.params.userId as string;
  try {
    const projection = await resolvePublicPersonProjection(session, userId);
    if (!projection) {
      res.status(404).json({ error: 'User not found or hidden' });
      return;
    }
    res.json(projection);
  } catch (error) {
    console.error('Error fetching public user projection:', error);
    res.status(500).json({ error: 'Failed to fetch user' });
  } finally {
    await session.close();
  }
});

export default router;
