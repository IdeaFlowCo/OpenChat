import type { ManagedTransaction } from 'neo4j-driver';
import { assertCommunityPosting, CommunityError } from '../services/communities.js';
import { publishConversationEvent } from '../services/conversationEvents.js';
import { withConversationLock } from '../services/conversationLock.js';
import { Server, Socket } from 'socket.io';
import { nanoid } from 'nanoid';
import { getDriver } from '../db.js';
import { legacyEmailProjection } from '../privacy/legacyEmailCompat.js';
import { validateToken, AuthUser } from '../middleware/auth.js';
import { sendPushToUser } from '../services/push.js';
import { processLinkPreviews } from '../services/linkPreview.js';
import { createThoughtsFromMessageTags } from '../services/extractThoughtsFromMessage.js';
import { maybeTriggerAssistant } from '../services/assistantTrigger.js';
import { maybeTriggerSecretary } from '../services/secretary.js';
import { getDatabaseStatus, noteDatabaseError } from '../services/databaseHealth.js';
import { maybeTriggerThreadAgent } from '../services/threadAgent.js';
import { MESSAGE_ID_BELONGS_TO_SEND, MESSAGE_ID_IN_USE, parseClientMessageId } from '../services/messageId.js';
import { dispatchMessageEvent } from '../services/webhookDispatch.js';
import { resolveMentionedUserIds } from '../services/messageMentions.js';
import { scheduleVisionReplyDelivery } from '../services/visionBridge.js';
import { embedAndStoreMessage } from '../services/embeddings.js';
import { parseEmojiSize } from '../services/emojiMessage.js';
import { sendTickle } from '../services/tickle.js';

interface AuthenticatedSocket extends Socket {
  user?: AuthUser;
}

type MessageAuthorizationSession = {
  run: (query: string, params: Record<string, unknown>) => Promise<{
    records: Array<{ get: (key: string) => unknown }>;
  }>;
};

export type MessageSendAuthorization = 'allowed' | 'announcement' | 'blocked' | 'not_participant';

/** Shared, directly testable authorization boundary for the primary socket send path. */
export async function authorizeSocketMessageSend(
  session: MessageAuthorizationSession,
  userId: string,
  conversationId: string,
): Promise<MessageSendAuthorization> {
  const check = await session.run(`
    MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
    RETURN c.communityKind AS communityKind, exists {
      MATCH (other:User)-[:PARTICIPATES_IN]->(c)
      WHERE other.id <> $userId
        AND ((other)-[:BLOCKED]->(u) OR (u)-[:BLOCKED]->(other))
    } AS blockedRelationship
  `, { userId, conversationId });

  if (check.records.length === 0) return 'not_participant';
  if (check.records[0].get('blockedRelationship') === true) return 'blocked';
  return check.records[0].get('communityKind') === 'announcements' ? 'announcement' : 'allowed';
}

// Track which sockets are in which conversations
const conversationSockets = new Map<string, Set<string>>(); // conversationId -> socketIds
const socketConversations = new Map<string, Set<string>>(); // socketId -> conversationIds

// Track user presence
const userSockets = new Map<string, Set<string>>(); // userId -> socketIds
const socketUsers = new Map<string, string>(); // socketId -> userId

// Export the user-presence map so HTTP route handlers can check online status
// for "delivered" inference without a DB round-trip.
export function isUserOnline(userId: string): boolean {
  return (userSockets.get(userId)?.size ?? 0) > 0;
}

export async function broadcastMessageToParticipants(io: Server, conversationId: string, message: unknown): Promise<void> {
  await publishConversationEvent(io, conversationId, 'message:new', message);
}

// Serialize live room joins with roster changes, including server-initiated joins.
export async function joinUserSocketsToConversation(io: Server, userId: string, conversationId: string, transaction?: ManagedTransaction): Promise<boolean> {
  const join = async (tx: ManagedTransaction) => {
    const check = await tx.run(`MATCH (:User {id:$userId})-[:PARTICIPATES_IN]->(:Conversation {id:$conversationId}) RETURN true AS allowed`, { userId, conversationId });
    if (!check.records.length) {
      leaveUserSocketsFromConversation(io, userId, conversationId);
      return false;
    }
    for (const socketId of userSockets.get(userId) ?? []) {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket) continue;
      await socket.join(`conversation:${conversationId}`);
      if (!conversationSockets.has(conversationId)) conversationSockets.set(conversationId, new Set());
      conversationSockets.get(conversationId)!.add(socketId);
      if (!socketConversations.has(socketId)) socketConversations.set(socketId, new Set());
      socketConversations.get(socketId)!.add(conversationId);
    }
    return true;
  };
  return transaction ? join(transaction) : withConversationLock(conversationId, join);
}

// Reconcile live rooms after removal; content fanout separately checks current membership.
export function leaveUserSocketsFromConversation(io: Server, userId: string, conversationId: string): void {
  const sockets = userSockets.get(userId);
  if (!sockets) return;
  for (const socketId of sockets) {
    const s = io.sockets.sockets.get(socketId);
    if (!s) continue;
    s.leave(`conversation:${conversationId}`);
    conversationSockets.get(conversationId)?.delete(socketId);
    socketConversations.get(socketId)?.delete(conversationId);
  }
}

export function setupChatSocket(io: Server): void {
  // Authentication middleware
  io.use((socket: AuthenticatedSocket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) {
      return next(new Error('Authentication required'));
    }

    const user = validateToken(token);
    if (!user) {
      return next(new Error('Invalid token'));
    }
    // Vision partner sessions send over REST only; they never get a live socket.
    if (user.embedded === 'vision') return next(new Error('Invalid token'));

    socket.user = user;
    next();
  });

  io.on('connection', (socket: AuthenticatedSocket) => {
    const userId = socket.user!.userId;
    if (socket.user?.embedded && socket.user.exp) {
      const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, socket.user.exp * 1000 - Date.now()));
      socket.once('disconnect', () => clearTimeout(expiry));
    }
    console.log(`User connected: ${userId} (socket: ${socket.id})`);

    // Track user socket
    if (!userSockets.has(userId)) {
      userSockets.set(userId, new Set());
    }
    userSockets.get(userId)!.add(socket.id);
    socketUsers.set(socket.id, userId);
    socketConversations.set(socket.id, new Set());

    // Join a per-user room so we can emit targeted events (conversation:created,
    // participant:added) without requiring prior conversation:join. Fixes the
    // new-DM discovery race (OpenChat-09h).
    socket.join(`user:${userId}`);

    // Presence is best-effort. A database failure here must not become an
    // unhandled rejection in the socket event loop.
    // Update presence to online
    void bestEffortPresence(() => updateUserPresence(userId, 'available'));

    // Broadcast presence to contacts
    void bestEffortPresence(() => broadcastPresenceToContacts(io, userId, 'available'));

    // Join conversation room
    socket.on('conversation:join', async (conversationId: string) => {
      try {
        const joined = await joinUserSocketsToConversation(io, userId, conversationId);
        socket.emit(joined ? 'conversation:joined' : 'error', joined ? { conversationId } : { message: 'Not a participant of this conversation' });
      } catch {
        socket.emit('error', { message: 'Unable to join conversation' });
      }
    });

    // Leave conversation room
    socket.on('conversation:leave', (conversationId: string) => {
      socket.leave(`conversation:${conversationId}`);
      conversationSockets.get(conversationId)?.delete(socket.id);
      socketConversations.get(socket.id)?.delete(conversationId);
    });

    // Send message
    socket.on('message:send', async (data: {
      conversationId: string;
      content: string;
      messageType?: string;
      id?: string;
      replyToId?: string;
      assistantScope?: 'conversation' | 'universal';
      /** Hold-to-grow size of an emoji-only message (OpenChat-3aiu). */
      emojiSize?: number;
    }, callback) => {
      const { conversationId, content, messageType = 'text', replyToId, assistantScope } = data;

      if (assistantScope !== undefined && !['conversation','universal'].includes(assistantScope)) { callback?.({error:'Invalid assistant context'}); return; }
      if (!content || !conversationId) {
        callback?.({ error: 'conversationId and content required' });
        return;
      }
      // Card messages are server-internal because clients render them without
      // sender attribution. Never accept cardKind/cardPayload over the socket.
      if (messageType !== 'text') {
        callback?.({ error: "messageType must be 'text'" });
        return;
      }
      const emojiSize = parseEmojiSize(data.emojiSize, content);
      if (!emojiSize.ok) {
        callback?.({ error: emojiSize.error });
        return;
      }
      const clientMessageId = parseClientMessageId(data.id);
      if (!clientMessageId.ok) {
        callback?.({ error: clientMessageId.error });
        return;
      }

      const session = getDriver().session();
      try {
        // Verify participation and enforce blocks in both directions. A block
        // means neither side can send to the other, including through a group.
        const authorization = await authorizeSocketMessageSend(session, userId, conversationId);

        if (authorization === 'not_participant') {
          callback?.({ error: 'Not a participant' });
          return;
        }

        // Silently drop if blocked — return success to sender but don't persist or fan out.
        if (authorization === 'blocked') {
          callback?.({ success: true, dropped: true });
          return;
        }

        // Validate replyToId points to a message in THIS conversation
        // (OpenChat-uxj). Cross-conversation replies are rejected — they'd
        // leak content from a chat the recipients aren't part of. Mirrors the
        // REST route's check; this socket path is the PRIMARY send path.
        if (replyToId) {
          const replyCheck = await session.run(
            `MATCH (m:Message {id: $replyToId})-[:IN_CONVERSATION]->(c:Conversation {id: $conversationId})
             RETURN m.id AS id`,
            { replyToId, conversationId }
          );
          if (replyCheck.records.length === 0) {
            callback?.({ error: 'replyToId does not point to a message in this conversation' });
            return;
          }
        }

        // Idempotency: the client supplies a stable message id used by BOTH the
        // WebSocket path and the REST fallback. MERGE (create-if-absent) makes a
        // duplicate send (e.g. WS ack lost -> client retries over REST) collapse
        // to one row instead of persisting twice with different ids. See
        // OpenChat-60y. Fall back to a server id for older clients.
        const messageId = clientMessageId.id || nanoid();
        const now = new Date().toISOString();

        // --- Mention parsing (OpenChat-0jy), shared with the REST path ---
        const mentionedUserIds = await resolveMentionedUserIds(session, conversationId, userId, content);

        const persist = (tx: Pick<ManagedTransaction,'run'>) => tx.run(`
          MATCH (c:Conversation {id: $conversationId})
          MATCH (sender:User {id: $senderId})
          MERGE (m:Message {id: $id})
          ON CREATE SET
            m.content = $content,
            m.senderId = $senderId,
            m.conversationId = $conversationId,
            m.messageType = $messageType,
            m.mentions = $mentions,
            m.replyToId = $replyToId,
            m.assistantScope = $assistantScope,
            m.emojiSize = $emojiSize,
            m.createdAt = datetime($now),
            m._created = true
          WITH c, sender, m
          // openchat-dkv: an id that already names a message is only a retry of this
          // sender's own message here. Otherwise no row: nothing is linked or returned.
          WHERE ${MESSAGE_ID_BELONGS_TO_SEND}
          MERGE (m)-[:IN_CONVERSATION]->(c)
          MERGE (sender)-[:SENT]->(m)
          // Only a new message moves the chat: a late retry of an older send must not
          // put its text back in the preview or re-sort the chat (as on the REST path).
          FOREACH (_ IN CASE WHEN coalesce(m._created, false) THEN [1] ELSE [] END |
            SET c.updatedAt = datetime($now),
                c.lastMessageAt = datetime($now),
                c.lastMessagePreview = left(m.content, 100))
          WITH c, m, sender, coalesce(m._created, false) AS wasCreated
          REMOVE m._created
          WITH c, m, sender, wasCreated
          // OpenChat-uxj: hydrate the reply target so clients can render the
          // quote bubble without an extra fetch, exactly as the REST route does.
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
          content,
          senderId: userId,
          conversationId,
          messageType,
          mentions: mentionedUserIds,
          replyToId: replyToId ?? null,
          assistantScope: assistantScope ?? null,
          emojiSize: emojiSize.size,
          now
        });
        const result = authorization === 'announcement' ? await withConversationLock(conversationId,async tx => {
          if (await authorizeSocketMessageSend(tx,userId,conversationId) !== 'announcement') throw new Error('Conversation no longer available');
          await assertCommunityPosting(tx,userId,conversationId);
          return persist(tx);
        },[userId]) : await persist(session);

        if (result.records.length === 0) {
          callback?.({ error: MESSAGE_ID_IN_USE });
          return;
        }
        const message = convertToJS(result.records[0].get('message'));
        const participantIds = result.records[0].get('participantIds') as string[];
        const wasCreated = result.records[0].get('wasCreated') === true;

        // Broadcast to every participant's per-user room (reaches recipients who
        // haven't joined the conversation room). See OpenChat-60y.
        await broadcastMessageToParticipants(io, conversationId, message);

        // Outbound webhooks (openchat bot-channel): push to external subscribers
        // (e.g. groupbrain). Fire-and-forget, no-ops when no subscription.
        if (wasCreated) dispatchMessageEvent(message as Record<string, unknown>, participantIds);
        // A reply to a message sent from Vision goes back to the sender's Vision.
        if (wasCreated) scheduleVisionReplyDelivery(messageId, replyToId);

        // Async link preview fetch — non-blocking (OpenChat-hq2)
        processLinkPreviews(io, messageId, conversationId, content);

        // Hashtag → Thought extraction (openchat-1mo). This is the PRIMARY send
        // path for both apps (web + mobile send via 'message:send'); the REST
        // route was the only place this ran, so in-app #tags never created
        // Thoughts. Mirror it here: best-effort, fresh session, never blocks the
        // send; pass io so each Thought emits 'thought:created' live.
        if (content) {
          const tagSession = getDriver().session();
          void createThoughtsFromMessageTags(tagSession, {
            senderId: userId,
            messageId,
            conversationId,
            content,
            // Reply-tagging: a hashtag on a reply tags the PARENT message.
            replyToId: replyToId ?? null,
            io,
          })
            .catch((err) => console.warn('[thought-from-tag] socket create failed:', err))
            .finally(() => { void tagSession.close(); });
        }

        callback?.({ success: true, message });

        // Semantic search (openchat-bfn.2): best-effort embed of the new
        // message. Fire-and-forget; no-ops when OPENAI_API_KEY unset.
        if (content) {
          void embedAndStoreMessage(messageId, content)
            .catch((err) => console.warn('[embeddings] socket embed failed:', err));
        }

        // In-app Assistant bot (openchat-bfn.3): fire an assistant turn if this
        // conversation contains the bot. No-ops when sender is the bot itself.
        maybeTriggerAssistant({ senderId: userId, conversationId, io, messageId: String((message as {id: string}).id) });
        maybeTriggerSecretary({
          senderId: userId,
          conversationId,
          sourceMessageId: messageId,
          content,
          io,
        });
        // "@agent" tag: the sender's own built-in agent answers about this thread (openchat-6zn).
        // Sockets carry signed-in sessions only; embedded partner sessions cannot spend an agent budget.
        if (wasCreated && typeof content === 'string') {
          void maybeTriggerThreadAgent({
            driver: getDriver(), io, senderId: userId, conversationId, messageId, content,
            human: !socket.user?.embedded, broadcast: broadcastMessageToParticipants,
          });
        }

        // Fan-out push notifications to all OTHER participants. Fire-and-forget;
        // never block the message:send response on push delivery.
        // The mobile client's foreground handler suppresses the banner when the
        // user is already viewing the conversation. (OpenChat-vg7)
        fanoutPushForMessage(conversationId, userId, message, mentionedUserIds).catch((err) => {
          console.warn('[push] fanout error:', err);
        });
      } catch (error) {
        if (error instanceof CommunityError) { callback?.({error:error.message}); return; }
        console.error('Error sending message:', error);
        callback?.({ error: 'Failed to send message' });
      } finally {
        await session.close();
      }
    });

    // Tickle (OpenChat-m0xp): ask the server to post a tickle card to one
    // participant. The card itself is server-authored (see services/tickle.ts).
    socket.on('tickle:send', async (data: { conversationId?: string; targetUserId?: string }, callback) => {
      const conversationId = typeof data?.conversationId === 'string' ? data.conversationId : '';
      const targetUserId = typeof data?.targetUserId === 'string' ? data.targetUserId : '';
      if (!conversationId || !targetUserId) {
        callback?.({ error: 'conversationId and targetUserId required' });
        return;
      }
      try {
        const result = await sendTickle(io, userId, conversationId, targetUserId);
        if (!result.ok) {
          const copy = result.error === 'too_soon' ? 'Give them a moment before tickling again'
            : result.error === 'invalid_target' ? 'You can only tickle a person in this chat'
            : 'Not a participant';
          callback?.({ error: copy, code: result.error });
          return;
        }
        callback?.({ success: true, dropped: result.dropped === true, message: result.message });
      } catch (error) {
        console.error('Error sending tickle:', error);
        callback?.({ error: 'Failed to tickle' });
      }
    });

    // Typing indicators
    socket.on('typing:start', (conversationId: string) => {
      socket.to(`conversation:${conversationId}`).emit('typing:start', {
        conversationId,
        userId,
      });
    });

    socket.on('typing:stop', (conversationId: string) => {
      socket.to(`conversation:${conversationId}`).emit('typing:stop', {
        conversationId,
        userId,
      });
    });

    // Update presence
    socket.on('presence:update', async (data: { status?: string; statusMessage?: string }) => {
      // A client may send no payload at all; that must not throw inside this handler.
      const { status, statusMessage } = data ?? {};
      const validStatuses = ['available', 'away', 'busy', 'invisible', 'offline'];

      if (status && !validStatuses.includes(status)) {
        socket.emit('error', { message: 'Invalid status' });
        return;
      }

      await bestEffortPresence(() => updateUserPresence(userId, status || 'available', statusMessage));
      void bestEffortPresence(() => broadcastPresenceToContacts(io, userId, status || 'available', statusMessage));
    });

    // Heartbeat
    socket.on('heartbeat', async () => {
      // While the database is known to be away, do not queue one doomed write per heartbeat per client.
      if (!getDatabaseStatus().available) return;
      await bestEffortPresence(() => updateLastSeen(userId));
    });

    // Disconnect
    socket.on('disconnect', async () => {
      console.log(`User disconnected: ${userId} (socket: ${socket.id})`);

      // Clean up socket tracking
      userSockets.get(userId)?.delete(socket.id);
      const wentOffline = userSockets.get(userId)?.size === 0;
      if (wentOffline) userSockets.delete(userId);

      socketUsers.delete(socket.id);

      // Clean up conversation tracking
      const convs = socketConversations.get(socket.id);
      if (convs) {
        for (const convId of convs) {
          conversationSockets.get(convId)?.delete(socket.id);
        }
      }
      socketConversations.delete(socket.id);

      // In-memory tracking is cleaned up first, so a slow or unavailable database never delays it.
      if (wentOffline) {
        // User has no more connections - mark offline
        await bestEffortPresence(() => updateUserPresence(userId, 'offline'));
        void bestEffortPresence(() => broadcastPresenceToContacts(io, userId, 'offline'));
      }
    });
  });
}

/** Run a presence write or broadcast; a failure is recorded and dropped, never thrown. */
async function bestEffortPresence(task: () => Promise<void>): Promise<void> {
  try { await task(); }
  catch (error) { if (!noteDatabaseError(error)) console.warn('[presence] update failed:', (error as { code?: unknown })?.code ?? (error as Error)?.name ?? 'error'); }
}

async function updateUserPresence(userId: string, status: string, statusMessage?: string): Promise<void> {
  const session = getDriver().session();
  try {
    const now = new Date().toISOString();
    await session.run(`
      MATCH (u:User {id: $userId})
      SET u.presenceStatus = $status,
          u.statusMessage = $statusMessage,
          u.lastSeenAt = datetime($now),
          u.presenceUpdatedAt = datetime($now)
    `, { userId, status, statusMessage: statusMessage ?? null, now });
  } finally {
    await session.close();
  }
}

async function updateLastSeen(userId: string): Promise<void> {
  const session = getDriver().session();
  try {
    const now = new Date().toISOString();
    await session.run(`
      MATCH (u:User {id: $userId})
      SET u.lastSeenAt = datetime($now)
    `, { userId, now });
  } finally {
    await session.close();
  }
}

async function broadcastPresenceToContacts(io: Server, userId: string, status: string, statusMessage?: string): Promise<void> {
  // Get all users who have conversations with this user
  const session = getDriver().session();
  try {
    const result = await session.run(`
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)<-[:PARTICIPATES_IN]-(other:User)
      WHERE other.id <> $userId
      RETURN DISTINCT other.id AS contactId
    `, { userId });

    const contactIds = result.records.map(r => r.get('contactId'));

    // Emit to all sockets of contacts
    for (const contactId of contactIds) {
      const sockets = userSockets.get(contactId);
      if (sockets) {
        for (const socketId of sockets) {
          io.to(socketId).emit('presence:updated', {
            userId,
            status,
            statusMessage
          });
        }
      }
    }
  } finally {
    await session.close();
  }
}

/**
 * Send push notifications to every participant of a conversation except the
 * sender. Title is the sender name (falling back to email), body is the
 * message preview. Data carries conversationId + messageId so the mobile
 * client can navigate to the right thread on tap.
 *
 * For mentioned users in group chats the notification body reads:
 *   "You were mentioned in {convTitle} by {senderName}: {preview}"
 * vs the default "{senderName} in {convTitle}: {preview}".
 *
 * Fire-and-forget — logs but never throws to the caller.
 * OpenChat-0jy: added mentionedUserIds param.
 */
export async function fanoutPushForMessage(
  conversationId: string,
  senderId: string,
  message: unknown,
  mentionedUserIds: string[] = []
): Promise<void> {
  const m = message as {
    id?: string;
    content?: string;
    sender?: { name?: string; email?: string };
    sentByKind?: string | null;
  };
  const session = getDriver().session();
  try {
    // OpenChat-aes: collect each non-sender's mutedUntil so we can filter
    // out muted recipients before fanning out. mutedUntil is either:
    //   - null (not muted)
    //   - 'always' (muted indefinitely → never push)
    //   - ISO timestamp (muted until that point → check against now)
    const result = await session.run(
      `
      MATCH (c:Conversation {id: $conversationId})
      OPTIONAL MATCH (other:User)-[rel:PARTICIPATES_IN]->(c)
      WHERE other.id <> $senderId
      RETURN c { .title, .type } AS conv,
             collect({ id: other.id, mutedUntil: rel.mutedUntil }) AS recipients
      `,
      { conversationId, senderId }
    );
    if (result.records.length === 0) return;
    const rawRecipients = (result.records[0].get('recipients') as Array<{ id: string; mutedUntil: string | null }>) || [];
    const conv = result.records[0].get('conv') as { title?: string; type?: string } | null;
    const now = Date.now();
    // Mentioned users break through mute (standard chat-app behavior:
    // muting silences the room but @-mentions are explicit attention asks).
    const mentionAllowSet = new Set(mentionedUserIds);
    const recipientIds = rawRecipients
      .filter((r) => {
        if (!r.id) return false;
        if (mentionAllowSet.has(r.id)) return true;
        if (!r.mutedUntil) return true;
        if (r.mutedUntil === 'always') return false;
        const until = Date.parse(r.mutedUntil);
        return Number.isNaN(until) ? true : now >= until;
      })
      .map((r) => r.id);
    if (recipientIds.length === 0) return;

    const senderName = (m.sender?.name || 'Someone').trim();
    // Agent-sent messages say so on the lock screen too.
    const preview = `${m.sentByKind === 'agent' ? 'AI · ' : ''}${(m.content || '').slice(0, 140)}`;
    const mentionSet = new Set(mentionedUserIds);

    await Promise.all(
      recipientIds.map((uid) => {
        const isMentioned = mentionSet.has(uid);
        let title: string;
        let body: string;

        if (isMentioned && conv?.type === 'group') {
          // Mention-specific copy (OpenChat-0jy)
          const convTitle = conv.title ? ` in ${conv.title}` : '';
          title = `${senderName}${convTitle}`;
          body = `You were mentioned by ${senderName}: ${preview}`;
        } else {
          title =
            conv?.type === 'group' && conv.title
              ? `${senderName} in ${conv.title}`
              : senderName;
          body = preview;
        }

        return sendPushToUser(uid, {
          title,
          body,
          tag: `conv:${conversationId}`,
          data: {
            type: isMentioned ? 'mention' : 'message',
            conversationId,
            messageId: m.id,
            isMention: isMentioned,
          },
        }).catch((err) => {
          console.warn(`[push] send to ${uid} failed:`, err);
          return { delivered: 0, removed: 0, failed: 1 };
        });
      })
    );
  } finally {
    await session.close();
  }
}

function convertToJS(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object' && 'toNumber' in (value as object)) {
    return (value as { toNumber: () => number }).toNumber();
  }
  if (typeof value === 'object' && 'toString' in (value as object) && 'year' in (value as object)) {
    return (value as { toString: () => string }).toString();
  }
  if (Array.isArray(value)) return value.map(convertToJS);
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as object)) {
      result[k] = convertToJS(v);
    }
    return result;
  }
  return value;
}
