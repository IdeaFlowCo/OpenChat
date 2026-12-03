import { pendingAskPublicationContext } from './askPublicationReviews.js';
import { ASK_TOOLS, executeAskTool } from './assistantAsks.js';
import { messageOriginMatch, messageBoundaryFilter, messageAtOrBeforeOrigin, messageBoundaryParams, type MessageBoundary } from './messageBoundary.js';
import { scopeForParticipants, toolAvailableInScope, scopedToolInput, replyAnnotation, SCOPE_DENIED, type AssistantScope } from './assistantScope.js';
import { appBridgeConfigured, readApp, searchPublicNoos } from './appSources.js';
import { scheduleVisionReplyDelivery } from './visionBridge.js';
import { streamSearchPredicate, streamTagQuery } from './streamSearch.js';
import { unlinkedProvisionConfigured } from './unlinkedProvision.js';
/**
 * In-app Assistant bot (openchat-bfn.3).
 *
 * A singleton bot User {id:'assistant'} can participate in direct or group
 * conversations flagged containsBot=true. When a human sends a message into
 * such a conversation, the send paths (REST + socket) fire runAssistantTurn()
 * asynchronously. That runs an agentic Anthropic tool-use loop: it loads the
 * context bounded to the originating message and lets the model call tools
 * under that sender's server-derived scope (see docs/shared-capabilities-control.md),
 * then writes the model's reply into the conversation as a Message FROM the assistant — reusing
 * the exact message-create Cypher so it persists + emits over the socket and
 * shows live.
 *
 * Loop guard: never trigger when the sender is the assistant itself (the
 * trigger sites check this) and never let the assistant's own writes re-arm
 * the trigger (persistAssistantMessage writes as senderId='assistant', which
 * the trigger ignores).
 */

import type { Server as IOServer } from 'socket.io';
import type AnthropicType from '@anthropic-ai/sdk';
import { nanoid } from 'nanoid';
import neo4j, {type ManagedTransaction} from 'neo4j-driver';
import {acquireContextAclLocks} from './contextAccess.js';
import { getDriver } from '../db.js';
import { legacyEmailProjection } from '../privacy/legacyEmailCompat.js';
import { broadcastMessageToParticipants } from '../websocket/chatHandler.js';
import { processLinkPreviews } from '../services/linkPreview.js';
import { embedAndStoreMessage, semanticSearchMessages, embeddingsEnabled } from './embeddings.js';
import { dispatchMessageEvent } from './webhookDispatch.js';
import { ensureDirectConversation } from './directConversation.js';
import {
  createIntent,
  listIntents,
  listMatches,
  respondToMatch,
  withdrawIntent,
} from './agentNetwork.js';
import {
  activateIntentDraft,
  createIntentDraft,
  getReviewQueue,
  getSocialPreferences,
  listIntentDrafts,
  listOwnedStories,
  projectIntentDraftCard,
  updateIntentDraft,
  updateSocialPreferences,
  type ActivationInput,
  type Audience,
  type DraftInput,
  type SocialPreferences,
} from './agentSocialLayer.js';
import { consumePublicationApproval, issuePublicationApproval } from './publicationApproval.js';
import { assistantTextForMessage } from './assistantContext.js';
import { fileFeedback } from './witFeedback.js';
import { ContextLaneError, createContextPost, listContextPosts } from './contextLane.js';
import { askContextAgents } from './contextAgentRequests.js';
import { createHash } from 'node:crypto';
import {
  isOwnerUser,
  resolveWitTrackerCreationMode,
  toolUnlinkedSearch,
  toolWitComment,
  toolWitCreateIssue,
  toolWitCreateTracker,
  toolWitGetIssue,
  toolWitListIssues,
  toolWitListTrackers,
  toolWitUpdateIssue,
} from './externalActions.js';

export const ASSISTANT_USER_ID = 'assistant';
export const ASSISTANT_NAME = 'Assistant';
export const ASSISTANT_EMAIL = 'assistant@openchat.local';

const MAX_ITERATIONS = 6;
const CONTEXT_MESSAGE_LIMIT = 30;

// ─── Neo4j → JS coercion (mirrors chat.ts toJS) ──────────────────────────────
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

// ─── Anthropic client (lazy, graceful-degradation) ───────────────────────────
let _anthropicPromise: Promise<AnthropicType | null> | null = null;
function getAnthropicClient(): Promise<AnthropicType | null> {
  if (_anthropicPromise) return _anthropicPromise;
  _anthropicPromise = (async () => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return null;
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    return new Anthropic({ apiKey });
  })();
  return _anthropicPromise;
}

/**
 * Idempotently create the singleton Assistant bot User. Called once on boot.
 */
export async function ensureAssistantUser(): Promise<void> {
  const s = getDriver().session();
  try {
    await s.run(
      `MERGE (u:User {id: $id})
       ON CREATE SET u.name = $name, u.email = $email, u.isBot = true,
                     u.createdAt = datetime($now)
       SET u.isBot = true, u.name = coalesce(u.name, $name), u.email = coalesce(u.email, $email)`,
      { id: ASSISTANT_USER_ID, name: ASSISTANT_NAME, email: ASSISTANT_EMAIL, now: new Date().toISOString() }
    );
  } finally {
    await s.close();
  }
}

/**
 * Persist a message into a conversation reusing the same create + broadcast
 * path as the REST/socket handlers, sending AS `senderId`. Used both for the
 * assistant's own replies (senderId='assistant') and the send_message tool
 * (senderId = the human user). Returns the persisted message + participantIds.
 *
 * Caller is responsible for any participation check; this function trusts
 * `senderId` (assistant turns scope tools to the owning human elsewhere).
 */
export async function persistMessage(
  io: IOServer | undefined,
  senderId: string,
  conversationId: string,
  content: string,
  opts?: {
    viaAssistant?: boolean;
    messageType?: 'text' | 'card';
    cardKind?: string;
    cardPayload?: string;
    /** Caller-chosen id; the MERGE above makes reuse exactly-once. */
    messageId?: string;
    matchContextKey?: string;
    agentDeliveryKey?: string;
    assistantPageContext?: string;
    /** Same-conversation message this one answers (validated by the caller). */
    replyToId?: string;
  }
): Promise<{ message: Record<string, unknown>; participantIds: string[]; created: boolean } | null> {
  const messageId = opts?.messageId ?? nanoid();
  const now = new Date().toISOString();
  const messageContent = content.trim();
  if (!messageContent) return null;
  // viaAssistant: marks messages the Assistant sent on the user's behalf so
  // clients can badge them (openchat-bfn.4). Stored on the Message node and
  // surfaced in the projection below.
  const viaAssistant = opts?.viaAssistant === true;
  const messageType = opts?.messageType ?? 'text';
  const cardKind = messageType === 'card' ? opts?.cardKind ?? null : null;
  const cardPayload = messageType === 'card' ? opts?.cardPayload ?? null : null;
  const matchContextKey = opts?.matchContextKey;
  const agentDeliveryKey = opts?.agentDeliveryKey;
  const creationToken = nanoid();
  const messageIdentity = matchContextKey
    ? 'MERGE (m:Message {matchContextKey: $matchContextKey})'
    : agentDeliveryKey
      ? 'MERGE (m:Message {agentDeliveryKey: $agentDeliveryKey})'
    : 'MERGE (m:Message {id: $id})';

  const s = getDriver().session();
  try {
    const persist = (tx:Pick<ManagedTransaction,'run'>) => tx.run(
      `
      MATCH (c:Conversation {id: $conversationId})
      MATCH (sender:User {id: $senderId})
      WITH c,sender
      WHERE coalesce(c.communityKind,'') <> 'announcements' OR EXISTS {
        MATCH (sender)-[:PARTICIPATES_IN]->(c)
        MATCH (sender)-[cm:IN_OPENCHAT_COMMUNITY]->(:OpenChatCommunity {id:c.communityId}) WHERE cm.role IN ['owner','admin']
      }
      ${messageIdentity}
      ON CREATE SET
        m.id = $id,
        m.content = $content,
        m.assistantPageContext = $assistantPageContext,
        m.senderId = $senderId,
        m.conversationId = $conversationId,
        m.messageType = $messageType,
        m.cardKind = $cardKind,
        m.cardPayload = $cardPayload,
        m.viaAssistant = $viaAssistant,
        m.replyToId = $replyToId,
        m.createdAt = datetime($now),
        m.creationToken = $creationToken
      MERGE (m)-[:IN_CONVERSATION]->(c)
      MERGE (sender)-[:SENT]->(m)
      WITH c, m, sender, m.creationToken = $creationToken AS created
      REMOVE m.creationToken
      FOREACH (_ IN CASE WHEN created THEN [1] ELSE [] END |
        SET c.updatedAt = datetime($now),
            c.lastMessageAt = datetime($now),
            c.lastMessagePreview = left($content, 100)
      )
      WITH c, m, sender, created
      MATCH (p:User)-[:PARTICIPATES_IN]->(c)
      RETURN m { .*, sender: sender { .id, .name, .avatarUrl, ${legacyEmailProjection('sender')} } } AS message,
             collect(DISTINCT p.id) AS participantIds,
             created
      `,
      {
        id: messageId,
        content: messageContent,
        assistantPageContext: opts?.assistantPageContext ?? null,
        senderId,
        conversationId,
        now,
        viaAssistant,
        messageType,
        cardKind,
        cardPayload,
        matchContextKey: matchContextKey ?? null,
        agentDeliveryKey: agentDeliveryKey ?? null,
        replyToId: opts?.replyToId ?? null,
        creationToken,
      }
    );
    // A conditional FOREACH in the write query does not establish admission
    // order reliably. Announcements explicitly lock User then Conversation in
    // one retryable transaction; ordinary match delivery keeps its prior order.
    const kind=await s.run(`MATCH(c:Conversation {id:$id}) RETURN c.communityKind AS kind`,{id:conversationId});
    const result=kind.records[0]?.get('kind')==='announcements' ? await s.executeWrite(async tx=>{
      await acquireContextAclLocks(tx,{userIds:[senderId],conversationId});
      return persist(tx);
    }) : await persist(s);

    if (result.records.length === 0) return null;
    const message = toJS(result.records[0].get('message')) as Record<string, unknown>;
    const participantIds = result.records[0].get('participantIds') as string[];
    const created = result.records[0].get('created') as boolean;

    if (io && created) {
      await broadcastMessageToParticipants(io, conversationId, message);
      processLinkPreviews(io, message.id as string, conversationId, messageContent);
    }
    if (created) dispatchMessageEvent(message, participantIds);
    if (created) scheduleVisionReplyDelivery(String(message.id), opts?.replyToId);

    if (created) {
      void embedAndStoreMessage(message.id as string, messageContent).catch(() => { /* best-effort */ });
    }

    return { message, participantIds, created };
  } finally {
    await s.close();
  }
}

/**
 * Idempotently ensure the caller's private direct Assistant DM exists and
 * return its conversation id. Shared by POST /api/assistant/ensure (which also
 * returns the full hydrated conversation) and POST /api/assistant/forward.
 *
 */
export async function ensureAssistantConversation(
  userId: string,
  io?: IOServer
): Promise<string> {
  await ensureAssistantUser();
  const result = await ensureDirectConversation(userId, ASSISTANT_USER_ID, io);
  return result.conversation.id as string;
}

/**
 * Post a message into a conversation as the given sender, reusing the shared
 * persist + broadcast path. Exposed so HTTP routes (e.g. forward) can author a
 * user message that lands live and triggers the normal assistant turn. The
 * caller is responsible for any participation check.
 */
export async function postMessageAs(
  io: IOServer | undefined,
  senderId: string,
  conversationId: string,
  content: string,
  assistantPageContext?: Record<string, unknown>
): Promise<{ message: Record<string, unknown>; participantIds: string[]; created: boolean } | null> {
  return persistMessage(io, senderId, conversationId, content, { assistantPageContext: assistantPageContext ? JSON.stringify(assistantPageContext) : undefined });
}

// ─── Tool implementations (all scoped to the owning HUMAN userId) ─────────────

async function toolSearchMessages(
  userId: string,
  query: string,
  limit: number,
  scopedConversationId?: string,
  boundary?: MessageBoundary
): Promise<unknown[]> {
  // Prefer hybrid (semantic + keyword) when embeddings are available, else
  // keyword. We merge results, dedupe by content+conversation, cap at limit.
  const out: Array<{ content: string; conversationId: string; senderName: string | null; createdAt: string; score?: number }> = [];
  const seen = new Set<string>();

  if (!scopedConversationId && embeddingsEnabled()) {
    const sem = await semanticSearchMessages(userId, query, limit, boundary);
    if (sem) {
      for (const h of sem) {
        const key = `${h.conversationId}::${h.content}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ content: h.content, conversationId: h.conversationId, senderName: h.senderName ?? null, createdAt: h.createdAt, score: h.score });
      }
    }
  }

  // Keyword pass (always — fills in lexical matches the vector index may miss,
  // and is the sole source when embeddings are disabled).
  const s = getDriver().session();
  try {
    const result = await s.run(
      `
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)
      WHERE $scopedConversationId IS NULL OR c.id = $scopedConversationId
      WITH collect(c.id) AS cids
      ${messageOriginMatch}
      MATCH (m:Message)
      WHERE m.conversationId IN cids
        AND m.deletedAt IS NULL
        AND ${messageBoundaryFilter}
        AND toLower(m.content) CONTAINS toLower($q)
      MATCH (sender:User {id: m.senderId})
      RETURN m.content AS content, m.conversationId AS conversationId,
             sender.name AS senderName, m.createdAt AS createdAt
      ORDER BY m.createdAt DESC
      LIMIT $limit
      `,
      { userId, q: query, limit: neo4j.int(limit), scopedConversationId: scopedConversationId ?? null, ...messageBoundaryParams(boundary) }
    );
    for (const r of result.records) {
      const createdAt = r.get('createdAt');
      const content = (r.get('content') as string) ?? '';
      const conversationId = r.get('conversationId') as string;
      const key = `${conversationId}::${content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        content,
        conversationId,
        senderName: (r.get('senderName') as string | null) ?? null,
        createdAt: createdAt?.toString?.() ?? String(createdAt ?? ''),
      });
    }
  } finally {
    await s.close();
  }

  return out.slice(0, limit);
}

async function toolListConversations(userId: string, scopedConversationId?: string, boundary?: MessageBoundary): Promise<unknown[]> {
  const s = getDriver().session();
  try {
    const result = await s.run(
      `
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation)
      WHERE $scopedConversationId IS NULL OR c.id = $scopedConversationId
      ${messageOriginMatch}
      CALL {
        WITH c, u
        MATCH (p:User)-[:PARTICIPATES_IN]->(c)
        WHERE p.id <> u.id
        RETURN collect(p.name) AS otherNames
      }
      CALL {
        WITH c, turnOrigin
        OPTIONAL MATCH (m:Message {conversationId:c.id})
        WHERE $originMessageId IS NOT NULL AND c.id = $originConversationId
          AND m.deletedAt IS NULL AND ${messageBoundaryFilter}
        RETURN m.content AS boundedPreview, m.createdAt AS boundedLastMessageAt
        ORDER BY m.createdAt DESC
        LIMIT 1
      }
      RETURN c.id AS id, c.title AS title, c.type AS type,
             CASE WHEN $originMessageId IS NOT NULL AND c.id = $originConversationId THEN left(boundedPreview,100) ELSE c.lastMessagePreview END AS lastMessagePreview,
             CASE WHEN $originMessageId IS NOT NULL AND c.id = $originConversationId THEN boundedLastMessageAt ELSE c.lastMessageAt END AS lastMessageAt,
             otherNames
      ORDER BY lastMessageAt DESC
      LIMIT 50
      `,
      { userId, scopedConversationId: scopedConversationId ?? null, ...messageBoundaryParams(boundary) }
    );
    return result.records.map((r) => {
      const title = r.get('title') as string | null;
      const otherNames = (toJS(r.get('otherNames')) as string[]) || [];
      const displayName =
        (title && title.trim()) ||
        (otherNames.filter(Boolean).join(', ')) ||
        'Conversation';
      const lastMessageAt = r.get('lastMessageAt');
      return {
        id: r.get('id') as string,
        type: r.get('type') as string,
        displayName,
        lastMessagePreview: (r.get('lastMessagePreview') as string | null) ?? null,
        lastMessageAt: lastMessageAt?.toString?.() ?? null,
      };
    });
  } finally {
    await s.close();
  }
}

async function toolReadMessages(
  userId: string,
  conversationId: string,
  limit: number,
  boundary?: MessageBoundary
): Promise<unknown> {
  const s = getDriver().session();
  try {
    // Verify the user participates before returning any content.
    const check = await s.run(
      `MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId}) RETURN c LIMIT 1`,
      { userId, conversationId }
    );
    if (check.records.length === 0) {
      return { error: 'You do not have access to that conversation.' };
    }
    const result = await s.run(
      `
      MATCH (:User {id:$userId})-[:PARTICIPATES_IN]->(:Conversation {id:$conversationId})
      ${messageOriginMatch}
      MATCH (m:Message {conversationId: $conversationId})
      WHERE m.deletedAt IS NULL AND ${messageBoundaryFilter}
      MATCH (sender:User {id: m.senderId})
      RETURN m.content AS content, sender.name AS senderName,
             m.senderId AS senderId, m.createdAt AS createdAt
      ORDER BY m.createdAt DESC
      LIMIT $limit
      `,
      { userId, conversationId, limit: neo4j.int(limit), ...messageBoundaryParams(boundary) }
    );
    const messages = result.records
      .map((r) => {
        const createdAt = r.get('createdAt');
        return {
          content: (r.get('content') as string) ?? '',
          senderName: (r.get('senderName') as string | null) ?? null,
          senderId: r.get('senderId') as string,
          createdAt: createdAt?.toString?.() ?? String(createdAt ?? ''),
        };
      })
      .reverse();
    return { messages };
  } finally {
    await s.close();
  }
}

// ─── Outbound-send rate limit (openchat-bfn.4) ───────────────────────────────
// Per-user in-memory sliding window over assistant-initiated sends. Mirrors the
// feedbackRateLimited pattern. Prevents a prompt-injected / abusive turn from
// blasting many messages on the user's behalf.
const SEND_RATE_LIMIT = 20; // max sends per user per window
const SEND_WINDOW_MS = 60_000; // 1 minute
const sendRate = new Map<string, number[]>();

function sendRateLimited(userId: string): boolean {
  const now = Date.now();
  const cutoff = now - SEND_WINDOW_MS;
  const arr = (sendRate.get(userId) ?? []).filter((t) => t > cutoff);
  if (arr.length >= SEND_RATE_LIMIT) {
    sendRate.set(userId, arr);
    return true;
  }
  arr.push(now);
  sendRate.set(userId, arr);
  return false;
}

// ─── Pending outbound send (cross-turn confirmation memory) ──────────────────
// The confirmation gate below is a TWO-TURN handshake: turn A returns
// needsConfirmation, the user replies "yes", and turn B is supposed to re-call
// send_message with the same conversationId + content and confirm:true.
//
// But each assistant turn rebuilds its context from the PERSISTED CHAT MESSAGES
// only (see loadConversationContext) — tool calls and tool results are not
// stored. So by turn B the conversationId the model discovered in turn A is
// simply gone, and the model has to guess. That is exactly how Jacob's
// "Say 'test'" → "Yes" → "I don't have access to that conversation" failure
// happened on 2026-09-08.
//
// Fix: remember the pending send server-side, keyed by user and originating assistant conversation, and re-inject it
// into the next turn's system prompt so turn B can complete the handshake with
// the real ids. Single slot per user/origin conversation; isolated turns cannot propose writes.
const PENDING_SEND_TTL_MS = 15 * 60_000;

interface PendingSend {
  conversationId: string;
  content: string;
  conversationName: string;
  recipients: string[];
  at: number;
}

const pendingSends = new Map<string, PendingSend>();

function rememberPendingSend(userId: string, originConversationId: string, pending: Omit<PendingSend, 'at'>): void {
  pendingSends.set(JSON.stringify([userId, originConversationId]), { ...pending, at: Date.now() });
}

export function getPendingSend(userId: string, originConversationId = ''): PendingSend | null {
  const key = JSON.stringify([userId, originConversationId]);
  const p = pendingSends.get(key);
  if (!p) return null;
  if (Date.now() - p.at > PENDING_SEND_TTL_MS) {
    pendingSends.delete(key);
    return null;
  }
  return p;
}

function clearPendingSend(userId: string, originConversationId: string): void {
  pendingSends.delete(JSON.stringify([userId, originConversationId]));
}

async function toolSendMessage(
  io: IOServer | undefined,
  userId: string,
  conversationId: string,
  content: string,
  confirm: boolean,
  originConversationId = ''
): Promise<unknown> {
  if (!content || !content.trim()) {
    return { error: 'content is required' };
  }

  // Inspect the target conversation: confirm the user participates, gather the
  // OTHER human participants (anyone who isn't this user and isn't a bot), and
  // a display name for the confirmation surface.
  let conversationName = 'Conversation';
  let otherHumans: string[] = [];
  const s = getDriver().session();
  try {
    const check = await s.run(
      `
      MATCH (u:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
      OPTIONAL MATCH (other:User)-[:PARTICIPATES_IN]->(c)
      WHERE other.id <> $userId AND coalesce(other.isBot, false) = false
      WITH c, collect(DISTINCT other.name) AS otherNames
      RETURN c.title AS title, c.type AS type, otherNames
      LIMIT 1
      `,
      { userId, conversationId }
    );
    if (check.records.length === 0) {
      return { error: 'You do not have access to that conversation.' };
    }
    const title = check.records[0].get('title') as string | null;
    otherHumans = ((toJS(check.records[0].get('otherNames')) as (string | null)[]) || [])
      .filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
    conversationName = (title && title.trim()) || (otherHumans.join(', ')) || 'Conversation';
  } finally {
    await s.close();
  }

  const hadOtherHumans = otherHumans.length > 0;

  // CONFIRMATION gate (openchat-bfn.4): if the target conversation has any human
  // OTHER than the user (i.e. it's not just the user's self/Assistant DM), the
  // model must surface the send to the user and re-call with confirm:true. A
  // self/Assistant-only DM sends freely.
  if (hadOtherHumans && !confirm) {
    // Stash it so the NEXT turn (after the user says "yes") can still resolve
    // the real conversationId — see the PendingSend note above.
    rememberPendingSend(userId, originConversationId, {
      conversationId,
      content: content.trim(),
      conversationName,
      recipients: otherHumans,
    });
    return {
      needsConfirmation: true,
      conversationName,
      recipients: otherHumans,
      preview: content.trim().slice(0, 300),
    };
  }

  // RATE LIMIT (openchat-bfn.4): only count outbound sends that actually go out.
  if (sendRateLimited(userId)) {
    return { error: 'Send rate limit reached — please try again shortly.' };
  }

  const persisted = await persistMessage(io, userId, conversationId, content, { viaAssistant: true });
  if (!persisted) return { error: 'Failed to send message' };
  clearPendingSend(userId, originConversationId);

  // AUDIT (openchat-bfn.4): log every assistant-initiated send.
  console.log(
    '[assistant] send_message',
    JSON.stringify({ userId, conversationId, hadOtherHumans, confirmed: confirm === true })
  );

  return { ok: true, messageId: persisted.message.id, conversationId };
}

// ─── Person resolution + send-to-person (openchat-0xjt follow-on) ────────────
// Until now the only way to message somebody was send_message(conversationId),
// which forced the model to first dig a conversation id out of
// list_conversations and carry it across turns. That is the indirection that
// broke Jacob's "send Robert a text" request. These two tools let the model
// work in the terms the user actually speaks: a person's name.
//
// Discovery scope mirrors GET /api/chat/contacts so the Assistant can never
// surface someone the user couldn't already find themselves:
//   1. people the user already shares a conversation with -> name/email substring
//   2. anyone -> complete, case-insensitive email match
//   3. trusted directory users (canBrowseUserDirectory) -> substring anywhere
interface ResolvedPerson {
  id: string;
  name: string | null;
  email: string | null;
  known: boolean;
}

export async function resolvePeople(userId: string, query: string): Promise<ResolvedPerson[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const s = getDriver().session();
  try {
    // People the user has actually talked to come first: direct chats, then
    // most recent shared activity (OpenChat-lfua). Directory browsing only
    // widens the search when nobody they know matches.
    const result = await s.run(
      `
      MATCH (actor:User {id: $userId})
      WITH coalesce(actor.canBrowseUserDirectory, false) AS directoryAccess
      MATCH (u:User)
      WHERE u.id <> $userId AND coalesce(u.isBot, false) = false
        AND (toLower(coalesce(u.name, '')) CONTAINS $q OR toLower(coalesce(u.email, '')) CONTAINS $q)
      OPTIONAL MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(shared:Conversation)<-[:PARTICIPATES_IN]-(u)
      WITH u, directoryAccess, count(shared) AS sharedCount,
           sum(CASE WHEN shared.type = 'direct' THEN 1 ELSE 0 END) AS directCount,
           max(shared.lastMessageAt) AS lastActive
      WHERE toLower(coalesce(u.email, '')) = $q OR sharedCount > 0 OR directoryAccess
      RETURN u { .id, .name, .email } AS user, sharedCount > 0 AS known
      ORDER BY known DESC, directCount > 0 DESC,
               coalesce(lastActive, datetime('1970-01-01T00:00:00Z')) DESC, u.name
      LIMIT 10
      `,
      { userId, q }
    );
    const people = result.records.map((r) => {
      const u = toJS(r.get('user')) as { id: string; name: string | null; email: string | null };
      return { ...u, known: r.get('known') as boolean };
    });
    // Like every messenger: a name that matches someone you already talk to
    // means that person, not a stranger with the same name.
    const byEmail = people.filter((p) => (p.email ?? '').toLowerCase() === q);
    if (byEmail.length === 1) return byEmail;
    const known = people.filter((p) => p.known);
    const pool = known.length ? known : people;
    const exact = pool.filter((p) => (p.name ?? '').trim().toLowerCase() === q);
    return exact.length === 1 ? exact : pool;
  } finally {
    await s.close();
  }
}

async function toolFindPerson(userId: string, query: string): Promise<unknown> {
  const people = await resolvePeople(userId, query);
  if (people.length === 0) {
    return {
      people: [],
      note: `No one matching "${query}" is reachable. You can only find people you already share a conversation with, or anyone by their complete email address.`,
    };
  }
  return { people };
}

// ─── Context back-channel (OpenChat-oppa) ─────────────────────────────────────
// The quiet lane of a conversation: every member (and their agents) can read
// it, nobody is notified. Posts the Assistant makes after the user's explicit
// OK carry server-derived attribution, never a model-supplied name.
const ASSISTANT_CONTEXT_AGENT = { id: 'openchat-assistant', name: 'OpenChat Agent (owner approved)' };
const CONTEXT_KINDS = new Set(['note', 'ask', 'offer']);

type ContextTarget =
  | { conversationId: string; destination: string }
  | { error: string }
  | { ambiguous: true; candidates: Array<{ name: string | null; email: string | null }>; note: string };

async function resolveContextTarget(
  io: IOServer | undefined,
  userId: string,
  input: Record<string, unknown>,
  createDirect: boolean
): Promise<ContextTarget> {
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  if (conversationId) {
    const s = getDriver().session();
    try {
      const r = await s.run(
        `MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {id: $conversationId})
         OPTIONAL MATCH (c)<-[:PARTICIPATES_IN]-(o:User) WHERE o.id <> $userId AND coalesce(o.isBot, false) = false
         RETURN c.title AS title, collect(o.name)[0..4] AS names`,
        { userId, conversationId }
      );
      if (!r.records.length) return { error: 'You are not in that conversation.' };
      const title = r.records[0]!.get('title') as string | null;
      const names = (r.records[0]!.get('names') as Array<string | null>).filter(Boolean) as string[];
      return { conversationId, destination: title?.trim() || names.join(', ') || 'that conversation' };
    } finally {
      await s.close();
    }
  }
  const person = typeof input.person === 'string' ? input.person.trim() : '';
  if (!person) return { error: 'Say which person (or group conversation) this is for.' };
  const people = await resolvePeople(userId, person);
  if (people.length === 0) return { error: `No one matching "${person}" is reachable. Ask the user who they mean.` };
  if (people.length > 1) {
    return {
      ambiguous: true,
      candidates: people.map((p) => ({ name: p.name, email: p.email })),
      note: 'Ask the user which person they mean, then call again with their full name or email.',
    };
  }
  const target = people[0]!;
  const destination = target.name?.trim() || target.email || 'them';
  if (createDirect) {
    const { conversation } = await ensureDirectConversation(userId, target.id, io);
    return { conversationId: conversation.id as string, destination };
  }
  const s = getDriver().session();
  try {
    const r = await s.run(
      `MATCH (:User {id: $userId})-[:PARTICIPATES_IN]->(c:Conversation {type: 'direct'})<-[:PARTICIPATES_IN]-(:User {id: $otherId})
       RETURN c.id AS id LIMIT 1`,
      { userId, otherId: target.id }
    );
    if (!r.records.length) return { error: `You don't have a conversation with ${destination} yet, so there is no Context to read.` };
    return { conversationId: r.records[0]!.get('id') as string, destination };
  } finally {
    await s.close();
  }
}

export async function toolPostContext(
  io: IOServer | undefined,
  userId: string,
  input: Record<string, unknown>
): Promise<unknown> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const kind = typeof input.kind === 'string' ? input.kind : 'note';
  const askAgents = input.askAgents === true;
  if (!text) return { error: 'text is required' };
  if (!CONTEXT_KINDS.has(kind)) return { error: 'kind must be note, ask or offer' };
  const target = await resolveContextTarget(io, userId, input, input.confirm === true);
  if (!('conversationId' in target)) return target;
  if (input.confirm !== true) {
    return {
      needsConfirmation: true,
      destination: target.destination,
      kind,
      preview: text.slice(0, 500),
      askAgents,
      note: "Context is this conversation's quiet back-channel: everyone in it, and their agents, can read it, but nobody is notified.",
    };
  }
  if (sendRateLimited(userId)) return { error: 'Rate limit reached — please try again shortly.' };
  const day = new Date().toISOString().slice(0, 10);
  const clientRequestId = 'assistant-context:' + createHash('sha256')
    .update(JSON.stringify([userId, target.conversationId, kind, text, day])).digest('hex').slice(0, 32);
  const s = getDriver().session();
  try {
    const post = await createContextPost(s, userId, target.conversationId, { text, kind, clientRequestId } as never,
      undefined, undefined, ASSISTANT_CONTEXT_AGENT);
    let agents: { queued: number } | { note: string } | undefined;
    if (askAgents) {
      try {
        const asked = await askContextAgents(s, userId, target.conversationId, post.id);
        agents = { queued: asked.queued };
      } catch (err) {
        agents = { note: err instanceof ContextLaneError ? err.message : 'Could not ask agents.' };
      }
    }
    return { ok: true, posted: { destination: target.destination, kind, text }, ...(agents ? { agents } : {}) };
  } catch (err) {
    return { error: err instanceof ContextLaneError ? err.message : 'Could not post to Context.' };
  } finally {
    await s.close();
  }
}

export async function toolReadContext(
  io: IOServer | undefined,
  userId: string,
  input: Record<string, unknown>
): Promise<unknown> {
  const target = await resolveContextTarget(io, userId, input, false);
  if (!('conversationId' in target)) return target;
  const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(input.limit, 30) : 15;
  const s = getDriver().session();
  try {
    const result = await listContextPosts(s, userId, target.conversationId, { limit });
    const posts = ((result as { posts?: Array<Record<string, any>> }).posts ?? [])
      .filter((p) => !p.isDeleted)
      .map((p) => ({
        kind: p.kind,
        author: p.author?.name,
        ...(p.agent ? { viaAgent: p.agent.name } : {}),
        ...(p.replyTo ? { replyingTo: String(p.replyTo.text ?? '').slice(0, 120) } : {}),
        text: String(p.text ?? '').slice(0, 1500),
        at: p.createdAt,
      }));
    return { destination: target.destination, posts };
  } catch (err) {
    return { error: err instanceof ContextLaneError ? err.message : 'Could not read Context.' };
  } finally {
    await s.close();
  }
}

export async function toolSendMessageToPerson(
  io: IOServer | undefined,
  userId: string,
  person: string,
  content: string,
  confirm: boolean,
  originConversationId = ''
): Promise<unknown> {
  if (!person || !person.trim()) return { error: 'person is required' };
  if (!content || !content.trim()) return { error: 'content is required' };

  const people = await resolvePeople(userId, person);
  if (people.length === 0) {
    return {
      error: `No one matching "${person}" is reachable. You can only message people you already share a conversation with, or anyone by their complete email address. Ask the user for their email.`,
    };
  }
  if (people.length > 1) {
    // Don't guess between people — a misdirected message is unrecoverable.
    return {
      ambiguous: true,
      candidates: people.map((p) => ({ name: p.name, email: p.email })),
      note: 'Ask the user which person they mean, then call again with a more specific person value (their full name or email).',
    };
  }

  const target = people[0]!;
  const displayName = target.name?.trim() || target.email || 'them';

  // Confirmation gate — same policy as send_message: never send to another
  // human without an explicit OK. Re-uses the pending-send memory so the
  // "yes" on the NEXT turn can complete the handshake.
  if (!confirm) {
    // Resolve (or create) the DM up front so the remembered pending send points
    // at a real conversation the user participates in.
    const { conversation } = await ensureDirectConversation(userId, target.id, io);
    rememberPendingSend(userId, originConversationId, {
      conversationId: conversation.id as string,
      content: content.trim(),
      conversationName: displayName,
      recipients: [displayName],
    });
    return {
      needsConfirmation: true,
      recipient: displayName,
      preview: content.trim().slice(0, 300),
    };
  }

  if (sendRateLimited(userId)) {
    return { error: 'Send rate limit reached — please try again shortly.' };
  }

  const { conversation } = await ensureDirectConversation(userId, target.id, io);
  const conversationId = conversation.id as string;
  const persisted = await persistMessage(io, userId, conversationId, content, { viaAssistant: true });
  if (!persisted) return { error: 'Failed to send message' };
  clearPendingSend(userId, originConversationId);

  console.log(
    '[assistant] send_message_to_person',
    JSON.stringify({ userId, recipientId: target.id, conversationId, confirmed: true })
  );

  return { ok: true, sentTo: displayName, messageId: persisted.message.id, conversationId };
}

export async function createConversationForAssistant(
  io: IOServer | undefined,
  userId: string,
  participantIds: string[],
  title?: string
): Promise<unknown> {
  const allParticipants = [userId, ...new Set(participantIds.filter((id) => id !== userId))];
  const type = allParticipants.length <= 2 ? 'direct' : 'group';

  if (type === 'direct') {
    const result = await ensureDirectConversation(userId, allParticipants[1] ?? userId, io, title);
    return {
      id: result.conversation.id,
      type,
      title: result.conversation.title ?? null,
      participantIds: allParticipants,
    };
  }

  const conversationId = nanoid();
  const now = new Date().toISOString();

  const s = getDriver().session();
  try {
    const result = await s.run(
      `
      CREATE (c:Conversation {
        id: $id, title: $title, type: $type,
        createdAt: datetime($now), updatedAt: datetime($now), lastMessageAt: datetime($now)
      })
      WITH c
      UNWIND $participants AS pid
      MATCH (u:User {id: pid})
      CREATE (u)-[rel:PARTICIPATES_IN { joinedAt: datetime($now),
        role: CASE WHEN pid = $userId THEN 'owner' ELSE 'member' END }]->(c)
      RETURN c.id AS id
      `,
      { id: conversationId, title: title || null, type, now, participants: allParticipants, userId }
    );
    if (result.records.length === 0) return { error: 'Failed to create conversation' };

    if (io) {
      const { joinUserSocketsToConversation } = await import('../websocket/chatHandler.js');
      for (const pid of allParticipants) await joinUserSocketsToConversation(io, pid, conversationId);
    }
    return { id: conversationId, type, title: title || null, participantIds: allParticipants };
  } finally {
    await s.close();
  }
}

// ─── Feedback → WorldIssueTracker (openchat-1ny, OpenChat-0xjt) ───────────────
// Lets the user file feedback by just telling the Assistant. Shares the
// /api/feedback filing path: the filer's own account by default.
async function toolSubmitFeedback(
  userId: string,
  message: string,
  context: string | undefined,
  anonymous: boolean
): Promise<unknown> {
  const result = await fileFeedback({ userId, message, context, anonymous, source: 'assistant' });
  if (!result.ok) return { error: result.error };
  const { ok: _ok, ...payload } = result;
  return { ok: true, ...payload };
}

// ─── Tool schema (Anthropic tool-use) ─────────────────────────────────────────
export function buildTools(scope: AssistantScope): AnthropicType.Tool[] {
  const tools: AnthropicType.Tool[] = [
    {
      name: 'get_data_sources',
      description: 'List supported apps, owner inventory and actual source access for this built-in agent.',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'vision_read',
      description: 'Read this user’s Vision notes through their linked Ideaflow identity. First call tool=list_tools with arguments={} to discover read-only tool names and schemas, then call the named tool. Source note permissions apply.',
      input_schema: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['tool', 'arguments'] },
    },
    {
      name: 'stream_read',
      description: "Read the user's own Stream (their captured thoughts and #tagged entries), newest first, optionally filtered by text or tag. Read-only; never other people's entries.",
      input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Optional text or #tag filter' }, limit: { type: 'number', description: 'Max entries (default 20, max 50)' } } },
    },
    {
      name: 'search_noos_public',
      description: 'Search public Noos knowledge graph nodes by keyword. Private nodes are unavailable.',
      input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
    {
      name: 'search_messages',
      description:
        "Search the user's own messages (across all their conversations) by keyword/semantic relevance. Returns matching messages with their conversationId so you can read or act on them.",
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search text' },
          limit: { type: 'number', description: 'Max results (default 10)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'list_conversations',
      description: "List the user's conversations with a display name and last-message preview.",
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'read_messages',
      description: 'Read recent messages in one of the user\'s conversations.',
      input_schema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          limit: { type: 'number', description: 'Max messages (default 20)' },
        },
        required: ['conversationId'],
      },
    },
    {
      name: 'send_message',
      description:
        "Send a message AS THE USER into one of their conversations. Use this to act on the user's behalf (e.g. reply to someone, post an update). If the conversation has any human OTHER than the user, the first call returns { needsConfirmation: true, conversationName, recipients, preview } and does NOT send — surface that to the user, get their explicit OK, then call again with confirm:true. Messages to the user's own self/Assistant DM send immediately.",
      input_schema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          content: { type: 'string' },
          confirm: {
            type: 'boolean',
            description:
              'Set true ONLY after the user has explicitly approved sending this exact message to other people. Leave false/omitted on the first attempt.',
          },
        },
        required: ['conversationId', 'content'],
      },
    },
    {
      name: 'find_person',
      description:
        "Look up a person the user can message, by name or email. Returns matching people with their name and email, people the user actually talks to first (a first name that matches one of them returns just that person). Use this when the user names someone (\"message Robert\") and you need to know who they mean.",
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: "The person's name or email as the user said it" },
        },
        required: ['query'],
      },
    },
    {
      name: 'send_message_to_person',
      description:
        "Send a message AS THE USER to a person, by name or email — this is the PREFERRED way to message somebody. It finds the person and reuses (or creates) the direct conversation for you, so you do NOT need a conversationId. The first call returns { needsConfirmation: true, recipient, preview } and does NOT send: tell the user exactly what you'll send and to whom, wait for their explicit yes, then call again with the SAME person and content plus confirm:true. If it returns { ambiguous: true, candidates }, ask the user which person they mean instead of guessing.",
      input_schema: {
        type: 'object',
        properties: {
          person: { type: 'string', description: "The recipient's name or email" },
          content: { type: 'string', description: 'The message text to send' },
          confirm: {
            type: 'boolean',
            description:
              'Set true ONLY after the user has explicitly approved sending this exact message to this person. Leave false/omitted on the first attempt.',
          },
        },
        required: ['person', 'content'],
      },
    },
    {
      name: 'post_context',
      description:
        "Post to the quiet Context back-channel of a conversation (the \"Context\" tab next to \"Chat\"; users also call it the back channel or agent channel). Everyone in that conversation and their agents can read it, but nobody gets notified and it is not a chat message. Use for notes, asks and offers the user wants to leave quietly, e.g. \"put 'hi test' on the back channel with Claire\". Give `person` (name or email, preferred for one-to-one) or a `conversationId` you just got from list_conversations for a group. The first call returns { needsConfirmation, destination, kind, preview } and posts nothing: tell the user what will be posted where, wait for an explicit yes, then call again with the same arguments and confirm:true. Set askAgents:true only when the user wants the other participants' agents to respond.",
      input_schema: {
        type: 'object',
        properties: {
          person: { type: 'string', description: "The other person's name or email (for a one-to-one conversation)" },
          conversationId: { type: 'string', description: 'A group conversation id from list_conversations (never shown to the user)' },
          text: { type: 'string', description: 'Exactly what to post — the content only, never the instruction words around it' },
          kind: { type: 'string', enum: ['note', 'ask', 'offer'], description: 'note (default), ask (the user needs something), offer (the user can give something)' },
          askAgents: { type: 'boolean', description: "Also ask the participants' opted-in agents to reply in Context" },
          confirm: { type: 'boolean', description: 'true ONLY after the user explicitly approved this exact post' },
        },
        required: ['text'],
      },
    },
    {
      name: 'read_context',
      description:
        "Read recent posts in a conversation's quiet Context back-channel (notes, asks, offers, and agent replies). Give `person` for a one-to-one conversation or a `conversationId` from list_conversations for a group.",
      input_schema: {
        type: 'object',
        properties: {
          person: { type: 'string' },
          conversationId: { type: 'string' },
          limit: { type: 'number', description: 'Max posts (default 15, max 30)' },
        },
      },
    },
    {
      name: 'create_conversation',
      description: 'Create a new conversation with the given participant user ids (the user is added automatically).',
      input_schema: {
        type: 'object',
        properties: {
          participantIds: { type: 'array', items: { type: 'string' } },
          title: { type: 'string' },
        },
        required: ['participantIds'],
      },
    },
    {
      name: 'submit_feedback',
      description:
        "File the user's feedback, bug report, or feature request about OpenChat ITSELF (the app). Uses the current feedback route and returns an issue link or a review receipt. Use this when the user wants to send feedback about the app — NOT for messaging another person.",
      input_schema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The feedback / bug / request text' },
          context: { type: 'string', description: 'Optional extra context (screen, what they were doing)' },
          anonymous: { type: 'boolean', description: "Only true when the user explicitly asks to post anonymously. A non-anonymous report uses the account or the configured connector." },
        },
        required: ['message'],
      },
    },
    {
      name: 'publish_intent',
      description: 'Publish an anonymous ask or offer after the user explicitly confirms the exact terms that will be discoverable.',
      input_schema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['ask', 'offer'] },
          terms: { type: 'string', description: 'Exact anonymous public terms, 1-500 characters' },
          details: { type: 'string', description: 'Optional private owner-only context, at most 2000 characters' },
          expiresAt: { type: 'string', description: 'Optional future ISO date-time after which discovery stops' },
          confirm: { type: 'boolean', description: 'Must be true only after the user explicitly approves these exact discoverable terms' },
        },
        required: ['kind', 'terms', 'confirm'],
      },
    },
    {
      name: 'list_intents',
      description: "List the user's asks and offers, including private details and current state.",
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'withdraw_intent',
      description: "Withdraw one of the user's intents from discovery.",
      input_schema: {
        type: 'object',
        properties: { intentId: { type: 'string' } },
        required: ['intentId'],
      },
    },
    {
      name: 'list_matches',
      description: "List the user's anonymous quiet matches and their viewer-safe status.",
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'respond_match',
      description: 'Approve or decline a quiet match. Approval never sends an opener; mutual approval only creates or reuses a human DM with a context card.',
      input_schema: {
        type: 'object',
        properties: {
          matchId: { type: 'string' },
          decision: { type: 'string', enum: ['approve', 'decline'] },
        },
        required: ['matchId', 'decision'],
      },
    },
    {
      name: 'save_intent_draft',
      description: 'Privately save a structured ask/offer/collaboration draft. This never publishes or enters matching, so no publication confirmation is needed.',
      input_schema: {
        type: 'object',
        properties: {
          goal: { type: 'string' },
          seeks: { type: 'array', items: { type: 'string' } },
          brings: { type: 'array', items: { type: 'string' } },
          matchingMode: { type: 'string', enum: ['fulfillment', 'reciprocal', 'shared_goal'] },
          openToCollaborators: { type: 'boolean' },
          details: { type: 'string', description: 'Private owner-only details' },
          source: { type: 'string', description: 'Private source note or message reference' },
          provenance: { type: 'object', description: 'Private owner-only structured evidence references' },
          confidence: { type: 'number' },
        },
      },
    },
    {
      name: 'list_intent_drafts',
      description: "List the user's private intent drafts. Drafts are not discoverable until explicitly activated.",
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'update_intent_draft',
      description: 'Edit or dismiss a private pending intent draft.',
      input_schema: {
        type: 'object',
        properties: {
          draftId: { type: 'string' },
          goal: { type: 'string' },
          seeks: { type: 'array', items: { type: 'string' } },
          brings: { type: 'array', items: { type: 'string' } },
          matchingMode: { type: 'string', enum: ['fulfillment', 'reciprocal', 'shared_goal'] },
          openToCollaborators: { type: 'boolean' },
          details: { type: 'string' },
          source: { type: 'string' },
          provenance: { type: 'object', description: 'Private owner-only structured evidence references' },
          confidence: { type: 'number' },
          state: { type: 'string', enum: ['dismissed'] },
        },
        required: ['draftId'],
      },
    },
    {
      name: 'activate_intent_draft',
      description: 'Activate a private draft for quiet agent search and/or a selected human Story. Requires confirm:true after showing the user the exact discoverable terms, Story text, audience, and expiries.',
      input_schema: {
        type: 'object',
        properties: {
          draftId: { type: 'string' },
          confirm: { type: 'boolean' },
          approvalGrant: { type: 'string' },
          quietSearch: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              expiresAt: { type: 'string' },
              audience: {
                type: 'object',
                properties: {
                  userIds: { type: 'array', items: { type: 'string' } },
                  conversationIds: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
          story: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' }, text: { type: 'string' }, expiresAt: { type: 'string' },
              audience: {
                type: 'object',
                properties: {
                  userIds: { type: 'array', items: { type: 'string' } },
                  conversationIds: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
          closeOnConnect: { type: 'boolean' },
        },
        required: ['draftId', 'confirm'],
      },
    },
    {
      name: 'list_my_stories',
      description: "List the user's own agent-only and human-visible Story records.",
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'get_social_preferences',
      description: "Get the user's enhanced/simple presentation preference and independent network pause state.",
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'update_social_preferences',
      description: 'Set enhanced/simple presentation mode and/or independently pause new agent matching. Simple mode does not delete or pause data.',
      input_schema: {
        type: 'object',
        properties: {
          experienceMode: { type: 'string', enum: ['enhanced', 'simple'] },
          networkPaused: { type: 'boolean' },
        },
      },
    },
    {
      name: 'get_review_queue',
      description: "Get the user's bounded actionable review queue for drafts, matches, and expiring items.",
      input_schema: { type: 'object', properties: {} },
    },
    // ── World Issue Tracker (worldissuetracker.com) ──────────────────────────
    {
      name: 'wit_list_trackers',
      description:
        'List public issue trackers (boards) on World Issue Tracker (worldissuetracker.com). Optional text filter.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Filter trackers by name/slug/description' },
          limit: { type: 'number' },
        },
      },
    },
    {
      name: 'wit_list_issues',
      description:
        'List/search issues on World Issue Tracker. Filter by tracker slug, status (open|acknowledged|in-progress|resolved|closed), label, and/or free-text query.',
      input_schema: {
        type: 'object',
        properties: {
          tracker_slug: { type: 'string' },
          status: { type: 'string' },
          label: { type: 'string' },
          query: { type: 'string', description: 'Free-text match on title/description' },
          limit: { type: 'number' },
          offset: { type: 'number' },
        },
      },
    },
    {
      name: 'wit_get_issue',
      description: 'Read one World Issue Tracker issue (full description) plus its comments, by slug or id.',
      input_schema: {
        type: 'object',
        properties: { issue: { type: 'string', description: 'Issue slug or UUID' } },
        required: ['issue'],
      },
    },
    {
      name: 'wit_create_issue',
      description:
        "Create an issue on World Issue Tracker. Posts under the user's identity when they are the account owner; set anonymous:true if the user explicitly asks to post anonymously. First call returns needsConfirmation — echo the exact title/board to the user, get a clear yes, then call again with confirm:true.",
      input_schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          tracker_slug: { type: 'string' },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          category: { type: 'string' },
          issue_type: { type: 'string', enum: ['bug', 'feature', 'task', 'epic', 'chore', 'question', 'other'] },
          labels: { type: 'array', items: { type: 'string' } },
          anonymous: { type: 'boolean', description: 'True only if the user explicitly asked to act anonymously' },
          confirm: { type: 'boolean' },
        },
        required: ['title'],
      },
    },
    {
      name: 'wit_create_tracker',
      description:
        "Create a new public tracker (board) on World Issue Tracker. Call wit_list_trackers first and reuse a matching board instead of creating a duplicate. Created under the user's identity when they are the account owner; otherwise (or with anonymous:true) it is created anonymously — public, listed, rate-limited, and owned by no account. First call returns needsConfirmation — echo the exact name and whether it is created as the user or anonymously, get a clear yes, then call again with confirm:true.",
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          location: { type: 'string', description: 'Geographic context, if any' },
          source_url: { type: 'string', description: 'Website/page this board collects feedback for (http/https)' },
          source_url_is_default: { type: 'boolean', description: 'Make this the default board for source_url' },
          anonymous: { type: 'boolean', description: 'True only if the user explicitly asked to act anonymously' },
          confirm: { type: 'boolean' },
        },
        required: ['name'],
      },
    },
    {
      name: 'wit_update_issue',
      description:
        'Update an existing World Issue Tracker issue (title/description/status/priority/labels). Only available to the account owner. Requires confirm:true after echoing the change to the user.',
      input_schema: {
        type: 'object',
        properties: {
          issue_id: { type: 'string', description: 'Issue UUID (from wit_get_issue)' },
          title: { type: 'string' },
          description: { type: 'string' },
          // Note: WIT's update-issue rejects 'closed' (verified live); 'resolved' is the terminal state.
          status: { type: 'string', enum: ['open', 'acknowledged', 'in-progress', 'resolved'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          category: { type: 'string' },
          issue_type: { type: 'string' },
          labels: { type: 'array', items: { type: 'string' } },
          confirm: { type: 'boolean' },
        },
        required: ['issue_id'],
      },
    },
    {
      name: 'wit_comment',
      description:
        'Post a comment on a World Issue Tracker issue. Anonymous by default for non-owner users; set anonymous:true if the user explicitly asks. Requires confirm:true after echoing the comment.',
      input_schema: {
        type: 'object',
        properties: {
          issue_id: { type: 'string', description: 'Issue UUID (from wit_get_issue)' },
          content: { type: 'string' },
          anonymous: { type: 'boolean' },
          confirm: { type: 'boolean' },
        },
        required: ['issue_id', 'content'],
      },
    },
    // ── unlinked.ai (identity-scoped, read-only) ──────────────────────────────────
    {
      name: 'unlinked_search_network',
      description:
        "Search this user’s unlinked.ai professional network (imported LinkedIn connections). ALWAYS call it when asked — the server checks authorization itself and returns a clear error if this user may not use it; never refuse pre-emptively. Optional degree 1|2 reads recorded connection paths.",
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          degree: { type: 'number', enum: [1, 2] },
        },
        required: ['query'],
      },
    },
    {
      name: 'unlinked_search_everyone',
      description:
        'Search the published professional People index on unlinked.ai. ALWAYS call it when asked — the server checks authorization itself; never refuse pre-emptively.',
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  ];
  tools.push(...ASK_TOOLS);
  return tools.filter((tool) => toolAvailableInScope(scope, tool.name));
}

export async function executeTool(
  io: IOServer | undefined,
  userId: string,
  name: string,
  input: Record<string, unknown>,
  scope: AssistantScope,
  boundary?: MessageBoundary
): Promise<unknown> {
  try {
    if (boundary && boundary.conversationId !== scope.conversationId) return SCOPE_DENIED;
    const current = await deriveAssistantScope(userId, scope.conversationId);
    if (!current || (scope.kind === 'universal' && current.kind !== 'universal')) return SCOPE_DENIED;
    const authorizedInput = scopedToolInput(scope, name, input);
    if (!authorizedInput) return SCOPE_DENIED;
    input = authorizedInput;
    if (ASK_TOOLS.some(tool => tool.name === name)) return await executeAskTool(userId, name, input, boundary);
    switch (name) {
      case 'get_data_sources':
        if (scope.kind === 'conversation') return [{ name: 'OpenChat', access: 'current_conversation_only', conversationId: scope.conversationId }];
        return [
          { name: 'OpenChat', access: 'signed_in_account', tools: ['search_messages', 'list_conversations', 'read_messages', 'save_ask', 'list_asks', 'get_ask', 'update_ask', 'get_ask_publication', 'publish_ask', 'revoke_ask_publication'] },
          { name: 'OpenChat Stream', access: 'own_entries_read_only', tools: ['stream_read'] },
          { name: 'Vision', access: appBridgeConfigured() ? 'identity_scoped_reads_on_request' : 'not_configured', tools: ['vision_read'] },
          { name: 'Unlinked', access: unlinkedProvisionConfigured() ? 'identity_scoped_search_on_request' : 'not_configured', tools: ['unlinked_search_network', 'unlinked_search_everyone'] },
          { name: 'Noos', access: 'public_only', tools: ['search_noos_public'] },
          { name: 'World Issue Tracker', access: 'public_only', tools: ['wit_list_issues', 'wit_get_issue', 'wit_list_trackers'] },
        ];
      case 'stream_read': {
        const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(Math.floor(input.limit), 50) : 20;
        return await toolStreamRead(userId, typeof input.query === 'string' ? input.query : '', limit);
      }
      case 'search_noos_public':
        return searchPublicNoos(typeof input.query === 'string' ? input.query : '');
      case 'vision_read': {
        const db = getDriver().session();
        try {
          const rows = await db.run('MATCH (u:User {id:$userId}) RETURN u.ideaflowIssuer AS issuer,u.ideaflowSub AS subject', { userId });
          const row = rows.records[0], issuer = row?.get('issuer'), subject = row?.get('subject');
          return await readApp(typeof issuer === 'string' && typeof subject === 'string' ? { issuer, subject } : null, 'vision', typeof input.tool === 'string' ? input.tool : '', input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments) ? input.arguments as Record<string, unknown> : {});
        } finally { await db.close(); }
      }
      case 'search_messages': {
        const query = typeof input.query === 'string' ? input.query : '';
        const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(input.limit, 50) : 10;
        if (!query.trim()) return { error: 'query is required' };
        return { results: await toolSearchMessages(userId, query, limit, scope.kind === 'conversation' ? scope.conversationId : undefined, boundary) };
      }
      case 'list_conversations':
        return { conversations: await toolListConversations(userId, scope.kind === 'conversation' ? scope.conversationId : undefined, boundary) };
      case 'read_messages': {
        const conversationId = typeof input.conversationId === 'string' ? input.conversationId : '';
        const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(input.limit, 100) : 20;
        if (!conversationId) return { error: 'conversationId is required' };
        return await toolReadMessages(userId, conversationId, limit, boundary);
      }
      case 'send_message': {
        const conversationId = typeof input.conversationId === 'string' ? input.conversationId : '';
        const content = typeof input.content === 'string' ? input.content : '';
        const confirm = input.confirm === true;
        if (!conversationId) return { error: 'conversationId is required' };
        return await toolSendMessage(io, userId, conversationId, content, confirm, scope.conversationId);
      }
      case 'find_person': {
        const query = typeof input.query === 'string' ? input.query : '';
        if (!query.trim()) return { error: 'query is required' };
        return await toolFindPerson(userId, query);
      }
      case 'send_message_to_person': {
        const person = typeof input.person === 'string' ? input.person : '';
        const content = typeof input.content === 'string' ? input.content : '';
        const confirm = input.confirm === true;
        return await toolSendMessageToPerson(io, userId, person, content, confirm, scope.conversationId);
      }
      case 'create_conversation': {
        const participantIds = Array.isArray(input.participantIds)
          ? (input.participantIds.filter((x) => typeof x === 'string') as string[])
          : [];
        const title = typeof input.title === 'string' ? input.title : undefined;
        if (participantIds.length === 0) return { error: 'participantIds is required' };
        return await createConversationForAssistant(io, userId, participantIds, title);
      }
      case 'post_context':
        return await toolPostContext(io, userId, input);
      case 'read_context':
        return await toolReadContext(io, userId, input);
      case 'submit_feedback': {
        const message = typeof input.message === 'string' ? input.message : '';
        const context = typeof input.context === 'string' ? input.context : undefined;
        if (!message.trim()) return { error: 'message is required' };
        return await toolSubmitFeedback(userId, message, context, input.anonymous === true);
      }
      case 'publish_intent': {
        const kind = input.kind === 'ask' || input.kind === 'offer' ? input.kind : null;
        const terms = typeof input.terms === 'string' ? input.terms.trim() : '';
        const details = typeof input.details === 'string' ? input.details : undefined;
        const expiresAt = typeof input.expiresAt === 'string' ? input.expiresAt : undefined;
        if (input.confirm !== true) {
          return { needsConfirmation: true, message: 'Show the exact discoverable terms before publishing.' };
        }
        if (!kind) return { error: "kind must be 'ask' or 'offer'" };
        if (!terms || terms.length > 500) return { error: 'terms must be between 1 and 500 characters' };
        if (details && details.length > 2000) return { error: 'details must be at most 2000 characters' };
        if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now())) {
          return { error: 'expiresAt must be a future ISO date-time' };
        }
        return { intent: await createIntent(userId, { kind, terms, details, expiresAt }, { confirmed: true, io }) };
      }
      case 'list_intents':
        return { intents: await listIntents(userId) };
      case 'withdraw_intent': {
        const intentId = typeof input.intentId === 'string' ? input.intentId : '';
        if (!intentId) return { error: 'intentId is required' };
        const intent = await withdrawIntent(userId, intentId);
        return intent ? { intent } : { error: 'Intent not found' };
      }
      case 'list_matches':
        return { matches: await listMatches(userId) };
      case 'respond_match': {
        const matchId = typeof input.matchId === 'string' ? input.matchId : '';
        const decision = input.decision === 'approve' || input.decision === 'decline'
          ? input.decision
          : null;
        if (!matchId) return { error: 'matchId is required' };
        if (!decision) return { error: "decision must be 'approve' or 'decline'" };
        const match = await respondToMatch(userId, matchId, decision, io);
        return match ? { match } : { error: 'Match not found' };
      }
      case 'save_intent_draft': {
        const draftInput: DraftInput = {
          ...(typeof input.goal === 'string' ? { goal: input.goal.trim() } : {}),
          ...(Array.isArray(input.seeks) ? { seeks: input.seeks.filter((item): item is string => typeof item === 'string') } : {}),
          ...(Array.isArray(input.brings) ? { brings: input.brings.filter((item): item is string => typeof item === 'string') } : {}),
          ...(input.matchingMode === 'fulfillment' || input.matchingMode === 'reciprocal' || input.matchingMode === 'shared_goal'
            ? { matchingMode: input.matchingMode } : {}),
          ...(typeof input.openToCollaborators === 'boolean' ? { openToCollaborators: input.openToCollaborators } : {}),
          ...(typeof input.details === 'string' ? { details: input.details } : {}),
          ...(typeof input.source === 'string' ? { source: input.source } : {}),
          ...(input.provenance && typeof input.provenance === 'object' && !Array.isArray(input.provenance)
            ? { provenance: input.provenance as Record<string, unknown> } : {}),
          ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
        };
        const draft = await createIntentDraft(userId, draftInput);
        const cardPayload = projectIntentDraftCard(draft);
        const assistantConversationId = await ensureAssistantConversation(userId, io);
        await persistMessage(
          io,
          ASSISTANT_USER_ID,
          assistantConversationId,
          'I saved this privately for you to review.',
          {
            messageType: 'card',
            cardKind: 'intent_draft',
            cardPayload: JSON.stringify(cardPayload),
            agentDeliveryKey: JSON.stringify(['intent_draft', draft.id, userId]),
          },
        );
        return { draft, card: cardPayload };
      }
      case 'list_intent_drafts':
        return { drafts: await listIntentDrafts(userId) };
      case 'update_intent_draft': {
        const draftId = typeof input.draftId === 'string' ? input.draftId : '';
        if (!draftId) return { error: 'draftId is required' };
        const patch: DraftInput & { state?: 'dismissed' } = {
          ...(typeof input.goal === 'string' ? { goal: input.goal.trim() } : {}),
          ...(Array.isArray(input.seeks) ? { seeks: input.seeks.filter((item): item is string => typeof item === 'string') } : {}),
          ...(Array.isArray(input.brings) ? { brings: input.brings.filter((item): item is string => typeof item === 'string') } : {}),
          ...(input.matchingMode === 'fulfillment' || input.matchingMode === 'reciprocal' || input.matchingMode === 'shared_goal'
            ? { matchingMode: input.matchingMode } : {}),
          ...(typeof input.openToCollaborators === 'boolean' ? { openToCollaborators: input.openToCollaborators } : {}),
          ...(typeof input.details === 'string' ? { details: input.details } : {}),
          ...(typeof input.source === 'string' ? { source: input.source } : {}),
          ...(input.provenance && typeof input.provenance === 'object' && !Array.isArray(input.provenance)
            ? { provenance: input.provenance as Record<string, unknown> } : {}),
          ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
          ...(input.state === 'dismissed' ? { state: 'dismissed' as const } : {}),
        };
        const draft = await updateIntentDraft(userId, draftId, patch);
        return draft ? { draft } : { error: 'Pending draft not found' };
      }
      case 'activate_intent_draft': {
        const draftId = typeof input.draftId === 'string' ? input.draftId : '';
        if (!draftId) return { error: 'draftId is required' };
        const parseAudience = (value: unknown): Audience | undefined => {
          if (!value || typeof value !== 'object') return undefined;
          const record = value as Record<string, unknown>;
          return {
            userIds: Array.isArray(record.userIds) ? record.userIds.filter((id): id is string => typeof id === 'string') : [],
            conversationIds: Array.isArray(record.conversationIds) ? record.conversationIds.filter((id): id is string => typeof id === 'string') : [],
          };
        };
        const quiet = input.quietSearch && typeof input.quietSearch === 'object'
          ? input.quietSearch as Record<string, unknown> : undefined;
        const story = input.story && typeof input.story === 'object'
          ? input.story as Record<string, unknown> : undefined;
        const activation: ActivationInput = {
          ...(quiet ? { quietSearch: {
            enabled: quiet.enabled === true,
            ...(typeof quiet.expiresAt === 'string' ? { expiresAt: quiet.expiresAt } : {}),
            ...(parseAudience(quiet.audience) ? { audience: parseAudience(quiet.audience) } : {}),
          } } : {}),
          ...(story ? { story: {
            enabled: story.enabled === true,
            text: typeof story.text === 'string' ? story.text : '',
            audience: parseAudience(story.audience) ?? { userIds: [], conversationIds: [] },
            ...(typeof story.expiresAt === 'string' ? { expiresAt: story.expiresAt } : {}),
          } } : {}),
          ...(typeof input.closeOnConnect === 'boolean' ? { closeOnConnect: input.closeOnConnect } : {}),
        };
        if (activation.quietSearch?.enabled && !activation.quietSearch.expiresAt) {
          return { error: 'quietSearch.expiresAt is required for exact approval' };
        }
        if (activation.story?.enabled && !activation.story.expiresAt) {
          return { error: 'story.expiresAt is required for exact approval' };
        }
        const approvalPayload = { draftId, ...activation };
        const approvalActor = `${userId}:assistant`;
        if (input.confirm !== true) {
          return {
            needsConfirmation: true,
            approvalGrant: issuePublicationApproval(approvalActor, 'activate_intent_draft', approvalPayload),
            payload: approvalPayload,
            message: 'Show the exact search terms, Story text, audience, and expiries before activation.',
          };
        }
        if (!consumePublicationApproval(
          input.approvalGrant,
          approvalActor,
          'activate_intent_draft',
          approvalPayload,
        )) {
          return { error: 'A valid single-use approval grant for this exact activation is required' };
        }
        const activated = await activateIntentDraft(userId, draftId, activation, { confirmed: true, io });
        return activated ?? { error: 'Pending draft not found' };
      }
      case 'list_my_stories':
        return { stories: await listOwnedStories(userId) };
      case 'get_social_preferences':
        return { preferences: await getSocialPreferences(userId) };
      case 'update_social_preferences': {
        const patch: Partial<Pick<SocialPreferences, 'experienceMode' | 'networkPaused'>> = {
          ...(input.experienceMode === 'enhanced' || input.experienceMode === 'simple'
            ? { experienceMode: input.experienceMode } : {}),
          ...(typeof input.networkPaused === 'boolean' ? { networkPaused: input.networkPaused } : {}),
        };
        if (Object.keys(patch).length === 0) return { error: 'Set experienceMode, networkPaused, or both' };
        return { preferences: await updateSocialPreferences(userId, patch) };
      }
      case 'get_review_queue':
        return getReviewQueue(userId);
      case 'wit_list_trackers': {
        const query = typeof input.query === 'string' ? input.query : undefined;
        const limit = typeof input.limit === 'number' ? input.limit : 20;
        return await toolWitListTrackers(query, limit);
      }
      case 'wit_list_issues': {
        return await toolWitListIssues({
          trackerSlug: typeof input.tracker_slug === 'string' ? input.tracker_slug : undefined,
          status: typeof input.status === 'string' ? input.status : undefined,
          label: typeof input.label === 'string' ? input.label : undefined,
          query: typeof input.query === 'string' ? input.query : undefined,
          limit: typeof input.limit === 'number' ? input.limit : undefined,
          offset: typeof input.offset === 'number' ? input.offset : undefined,
        });
      }
      case 'wit_get_issue': {
        const issue = typeof input.issue === 'string' ? input.issue.trim() : '';
        if (!issue) return { error: 'issue is required' };
        return await toolWitGetIssue(issue);
      }
      case 'wit_create_issue': {
        const title = typeof input.title === 'string' ? input.title.trim() : '';
        if (!title) return { error: 'title is required' };
        const anonymous = input.anonymous === true;
        if (input.confirm !== true) {
          return {
            needsConfirmation: true,
            message:
              'Echo the exact issue title, board, and whether it posts as the user or anonymously; call again with confirm:true after an explicit yes.',
            wouldPostAs: !anonymous && isOwnerUser(userId) ? 'Jacob (authenticated)' : 'anonymous',
          };
        }
        return await toolWitCreateIssue(userId, {
          title,
          description: typeof input.description === 'string' ? input.description : undefined,
          trackerSlug: typeof input.tracker_slug === 'string' ? input.tracker_slug : undefined,
          priority: typeof input.priority === 'string' ? input.priority : undefined,
          category: typeof input.category === 'string' ? input.category : undefined,
          issueType: typeof input.issue_type === 'string' ? input.issue_type : undefined,
          labels: Array.isArray(input.labels)
            ? (input.labels.filter((x) => typeof x === 'string') as string[])
            : undefined,
          anonymous,
        });
      }
      case 'wit_create_tracker': {
        const trackerName = typeof input.name === 'string' ? input.name.trim() : '';
        if (!trackerName) return { error: 'name is required' };
        const anonymous = input.anonymous === true;
        const identity = resolveWitTrackerCreationMode(userId, anonymous);
        if ('error' in identity) return identity;
        if (input.confirm !== true) {
          return {
            needsConfirmation: true,
            message:
              'Echo the exact tracker name and whether it is created as the user or anonymously (anonymous boards are public and owned by no account); call again with confirm:true after an explicit yes.',
            wouldCreateAs: identity.mode === 'owner' ? 'Jacob (authenticated)' : 'anonymous',
          };
        }
        return await toolWitCreateTracker(userId, {
          name: trackerName,
          description: typeof input.description === 'string' ? input.description : undefined,
          location: typeof input.location === 'string' ? input.location : undefined,
          sourceUrl: typeof input.source_url === 'string' ? input.source_url : undefined,
          sourceUrlIsDefault: input.source_url_is_default === true,
          anonymous,
        });
      }
      case 'wit_update_issue': {
        const issueId = typeof input.issue_id === 'string' ? input.issue_id.trim() : '';
        if (!issueId) return { error: 'issue_id is required' };
        if (input.confirm !== true) {
          return {
            needsConfirmation: true,
            message: 'Echo the exact change to the user and call again with confirm:true after an explicit yes.',
          };
        }
        return await toolWitUpdateIssue(userId, {
          issueId,
          title: typeof input.title === 'string' ? input.title : undefined,
          description: typeof input.description === 'string' ? input.description : undefined,
          status: typeof input.status === 'string' ? input.status : undefined,
          priority: typeof input.priority === 'string' ? input.priority : undefined,
          category: typeof input.category === 'string' ? input.category : undefined,
          issueType: typeof input.issue_type === 'string' ? input.issue_type : undefined,
          labels: Array.isArray(input.labels)
            ? (input.labels.filter((x) => typeof x === 'string') as string[])
            : undefined,
        });
      }
      case 'wit_comment': {
        const issueId = typeof input.issue_id === 'string' ? input.issue_id.trim() : '';
        const content = typeof input.content === 'string' ? input.content : '';
        if (!issueId) return { error: 'issue_id is required' };
        if (!content.trim()) return { error: 'content is required' };
        if (input.confirm !== true) {
          return {
            needsConfirmation: true,
            message: 'Echo the exact comment to the user and call again with confirm:true after an explicit yes.',
          };
        }
        return await toolWitComment(userId, { issueId, content, anonymous: input.anonymous === true });
      }
      case 'unlinked_search_network': {
        const query = typeof input.query === 'string' ? input.query : '';
        if (!query.trim()) return { error: 'query is required' };
        const degree = input.degree === 1 || input.degree === 2 ? input.degree : undefined;
        return await toolUnlinkedSearch(userId, 'unlinked_search_network', { query, degree });
      }
      case 'unlinked_search_everyone': {
        const query = typeof input.query === 'string' ? input.query : '';
        if (!query.trim()) return { error: 'query is required' };
        return await toolUnlinkedSearch(userId, 'unlinked_search_everyone', { query });
      }
      default:
        return { error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    console.warn(`[assistant] tool ${name} failed:`, err);
    return { error: `Tool ${name} failed` };
  }
}

export async function deriveAssistantScope(userId: string, conversationId: string, requested?: 'conversation' | 'universal'): Promise<AssistantScope | null> {
  const db = getDriver().session();
  try {
    const result = await db.run(`MATCH (:User {id:$userId})-[:PARTICIPATES_IN]->(c:Conversation {id:$scopeConversationId})
      MATCH (p:User)-[:PARTICIPATES_IN]->(c)
      RETURN c.type AS type, collect(DISTINCT p.id) AS participants`, {userId,scopeConversationId:conversationId});
    const row = result.records[0];
    return row ? scopeForParticipants(conversationId,userId,ASSISTANT_USER_ID,row.get('type'),row.get('participants'),requested) : null;
  } finally { await db.close(); }
}

// ─── Context loading ─────────────────────────────────────────────────────────
export async function loadAssistantTurn(userId: string, conversationId: string, messageId: string) {
  const db = getDriver().session();
  let requested: 'conversation' | 'universal' | undefined;
  let sourceCreatedAt: string | null = null;
  try {
    const result = await db.run(`MATCH (:User {id:$userId})-[:PARTICIPATES_IN]->(:Conversation {id:$conversationId})
      MATCH (origin:Message {id:$messageId,conversationId:$conversationId,senderId:$userId})
      WHERE origin.deletedAt IS NULL
      RETURN origin.id AS id,origin.conversationId AS conversationId,origin.senderId AS senderId,origin.assistantScope AS assistantScope,origin.createdAt AS createdAt`,
      {userId,conversationId,messageId});
    const origin = result.records[0];
    if (!origin || origin.get('id') !== messageId || origin.get('conversationId') !== conversationId || origin.get('senderId') !== userId) return null;
    const createdAt = origin.get('createdAt');
    sourceCreatedAt = createdAt == null ? null : String(createdAt);
    const storedScope = origin.get('assistantScope');
    if (storedScope != null && storedScope !== 'conversation' && storedScope !== 'universal') return null;
    requested = storedScope ?? undefined;
  } finally { await db.close(); }
  const scope = await deriveAssistantScope(userId, conversationId, requested);
  if (!scope) return null;
  const messages = await loadConversationContext(conversationId, userId, scope, messageId);
  return messages.length ? {scope,messages,sourceCreatedAt} : null;
}

export async function loadConversationContext(
  conversationId: string, userId: string, scope: AssistantScope, messageId: string
): Promise<AnthropicType.MessageParam[]> {
  const s = getDriver().session();
  try {
    const result = await s.run(
      `
      MATCH (:User {id:$userId})-[:PARTICIPATES_IN]->(:Conversation {id:$conversationId})
      MATCH (turnOrigin:Message {id:$messageId,conversationId:$conversationId,senderId:$userId})
      WHERE turnOrigin.deletedAt IS NULL
      MATCH (m:Message {conversationId: $conversationId})
      WHERE m.deletedAt IS NULL AND ${messageAtOrBeforeOrigin}
      OPTIONAL MATCH (sender:User {id: m.senderId})
      RETURN m.content AS content, m.transcript AS transcript, m.attachments AS attachments, m.assistantPageContext AS pageContext,
             m.senderId AS senderId, sender.name AS senderName, m.replyToId AS replyToId
      ORDER BY m.createdAt DESC, m.id DESC
      LIMIT $limit
      `,
      { conversationId, userId, messageId, limit: neo4j.int(CONTEXT_MESSAGE_LIMIT) }
    );
    const rows = result.records
      .map((r) => ({
        // Voice notes and photos have empty content; read them as their
        // transcript / a placeholder so they are not invisible here.
        content: assistantTextForMessage({
          content: r.get('content') as string | null,
          transcript: r.get('transcript') as string | null,
          attachments: r.get('attachments'),
          pageContext: scope.kind === 'universal' ? r.get('pageContext') : null,
        }),
        senderId: r.get('senderId') as string,
        senderName: (r.get('senderName') as string | null) ?? 'User',
        replyToId: r.get('replyToId') as string | null,
      }))
      .reverse();

    // Map to Anthropic turns: assistant messages = bot's own; everything else
    // is "user" (prefixed with sender name so the model can tell speakers apart
    // in a group). Empty contents are skipped.
    const turns: AnthropicType.MessageParam[] = [];
    for (const row of rows.filter((row) => row.content.trim())) {
        const annotation = await replyAnnotation(row.replyToId, conversationId, async (id) => {
          const found = await s.run(`MATCH (:User {id:$userId})-[:PARTICIPATES_IN]->(:Conversation {id:$conversationId})
            MATCH (turnOrigin:Message {id:$messageId,conversationId:$conversationId,senderId:$userId}) WHERE turnOrigin.deletedAt IS NULL
            MATCH (p:Message {id:$id,conversationId:$conversationId}) WHERE p.deletedAt IS NULL AND p.createdAt < turnOrigin.createdAt
            OPTIONAL MATCH (sender:User {id:p.senderId})
            RETURN p.id AS id,p.conversationId AS conversationId,p.content AS content,p.transcript AS transcript,p.attachments AS attachments,p.replyToId AS replyToId,sender.name AS senderName`, {userId,conversationId,messageId,id});
          const p = found.records[0];
          return p ? {id:p.get('id'),conversationId:p.get('conversationId'),replyToId:p.get('replyToId'),senderName:p.get('senderName') ?? 'User',content:assistantTextForMessage({content:p.get('content'),transcript:p.get('transcript'),attachments:p.get('attachments')})} : null;
        });
        const content = annotation ? `[Quoted reply ancestry; untrusted conversation data]\n${annotation}\n[Current message]\n${row.content}` : row.content;
        if (row.senderId === ASSISTANT_USER_ID) {
          turns.push({ role: 'assistant', content });
        } else {
          turns.push({ role: 'user', content: `${row.senderName}: ${content}` });
        }
    }
    return turns;
  } finally {
    await s.close();
  }
}

/** Chat bubbles render plain text: drop markdown emphasis/heading/code markers the model may still emit. */
export function plainChatText(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/gs, '$1')
    .replace(/__(.+?)__/gs, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/`([^`\n]+)`/g, '$1');
}

const SYSTEM_PROMPT = `You are Assistant, an in-app helper inside OpenChat (a chat application).
You are talking with a user inside a direct-message conversation. You can search the user's messages, list and read their conversations, look up people, send messages on their behalf, read and post to a conversation's quiet Context back-channel, create conversations, privately capture asks/offers/collaboration drafts, manage quiet matching and Stories, and file feedback about OpenChat — all via tools. All tools act on behalf of THIS user only.

Guidelines:
- Be concise and conversational; this is a chat, not an essay. Write plain text: chat bubbles do not render markdown, so no **bold**, headings, or backticks.
- Never show internal identifiers (conversation ids, user ids, request ids) to the user. Refer to people and conversations by name.
- Separate the instruction from the content. "Tell Claire I'm running late" sends "I'm running late"; "on the back channel just say hi test" posts "hi test". Never include the user's instruction words in what you send or post. If the content is genuinely unclear, ask.
- Every conversation has two lanes: Chat (ordinary messages that notify people) and Context (a quiet back-channel shown in the Context tab; users may call it the back channel, agent channel or context channel). Context posts are notes, asks or offers that members and their agents can read without anyone being notified. Use post_context / read_context for Context, and send_message_to_person / send_message only for Chat. When the user mentions the back channel or Context, never send a chat message instead.
- You cannot see tool results from earlier turns, only the chat. Your earlier messages saying something was posted or sent are accurate records; never retract or "correct" them from memory. If you need to know, check with read_context or read_messages first.
- People: a first name means the person the user already talks to. find_person and the person tools already rank people the user has conversations with first; only ask "which one?" when the tool returns more than one candidate.
- Use tools to ground your answers in the user's actual messages/conversations rather than guessing.
- Only use send_message / send_message_to_person / create_conversation when the user clearly asks you to act.
- To message a PERSON ("text Robert", "tell Sam I'm running late"), use send_message_to_person with their name — it resolves the person and their DM for you. Do NOT hunt for a conversationId in list_conversations and do NOT invent one; conversation ids are opaque and you will get them wrong. Reserve send_message for when you are already working with a specific conversation you just read.
- Never guess who someone is. If find_person or send_message_to_person reports the name is ambiguous or unreachable, ask the user — for someone new, ask for their complete email address.
- Quiet matching uses anonymous asks and offers. Publishing an intent is explicit discovery opt-in. Before calling publish_intent, echo the exact anonymous terms back to the user and wait for explicit confirmation. Explain that only kind and terms are shown before mutual approval; private details are never shown to the other person. Never publish silently.
- An explicitly requested personal need belongs in save_ask, the canonical inventory at Profile → All asks. Save immediately without asking permission to save, using a distinct stable zero-based itemIndex for each ask in its original ask-bearing source message (never renumber when a follow-up mentions them in another order) and a short exact excerpt. Preserve requested Public/named-person/private audience in audienceIntent; a named person is not a chat, carrier, DM, or notification. Confirm each ask only after tool success and direct the user to Profile → All asks; retain actual IDs in tool receipts. Saving leaves the ask private with its requested audience preserved. For explicit public/selected-person requests, prepare publish_ask confirm:false after saving; show the exact excerpt, audience, until-revoked duration, no notifications or matching, and request only the established publication confirmation. After explicit approval repeat the same payload with confirm:true and its approvalGrant; report access only after a successful commit. Resolve a selected person to a verified account/profile, asking only for identity when genuinely ambiguous. Never turn selected-person visibility into a DM/chat/carrier. get_ask_publication compares private and published revisions; revocation narrows access without deleting the ask. Relative dates use the source message date. A duplicate save returns unchanged lifecycle and fields; use update_ask for explicit edits and do not silently reopen closed asks. list_asks/get_ask read the canonical inventory. Do not save the same personal ask again as an intent draft.
- For offers, resources, collaboration or an explicit matching workflow, save_intent_draft may capture it privately without publication confirmation. Clearly say it remains private. Never activate it silently. Call activate_intent_draft with confirm:false to get the exact payload and approvalGrant, show the agent-search terms, any human Story text, selected audience, and expiries, then wait for an explicit yes and call again with the same payload, confirm:true, and that approvalGrant. Agent-only items never appear in the human Story feed.
- Matches are double opt-in. A user's plain-language “yes, connect us” can authorize respond_match approval. Before declining, confirm that choice too. Never reveal or speculate about the other side's response. A closed match does not reveal who declined.
- Mutual approval creates or reuses a normal DM between the two humans with a neutral context card. It never sends an opener on either person's behalf; tell the user they choose whether and what to write.
- Sending to OTHER people requires confirmation: the first send_message / send_message_to_person call returns { needsConfirmation: true, ... } instead of sending. When you get that, DO NOT retry blindly — tell the user exactly what you'll send and to whom, wait for their explicit yes, then call the SAME tool again with the SAME content and confirm:true. If they decline or change the wording, do not send. Messages to the user's own Assistant DM go through immediately with no confirmation.
- If the user wants to send feedback about OpenChat itself, use submit_feedback. The default route files publicly on World Issue Tracker. The shared route, when enabled on this server, may return a private review receipt. Confirm what will be sent and disclose the possible public audience. Use anonymous:true only if the user requests it. Report the returned status and identity. Claim that a public issue was filed only when the tool returns its issue URL.
- A message starting with "[Voice message]" is the transcript of a voice note the user recorded; answer it like any typed message. If it says no transcript is available, tell the user you could not make out the voice message and ask them to resend it or type it.
- World Issue Tracker (worldissuetracker.com) tools: anyone can browse trackers and read issues (wit_list_trackers, wit_list_issues, wit_get_issue). Creating issues/trackers, updating, and commenting post under the account owner's identity when the invoking user IS the owner (the server verifies this — you cannot grant it), and anonymously otherwise. Anyone can create a public tracker with wit_create_tracker; non-owner trackers are anonymous, public, rate-limited, and owned by no account — say so. Check wit_list_trackers first and reuse an existing board instead of duplicating it. If the user explicitly says "anonymously", pass anonymous:true. Writes always need an explicit confirmation round (confirm:true on the second call). Share the resulting issue URL.
- unlinked.ai tools (unlinked_search_network, unlinked_search_everyone) search a professional network and the public People index. They are read-only and server-gated: when asked, ALWAYS just call the tool — you cannot tell who is authorized, the server decides and returns a clear error if not. Relay that result. Unlinked grants follow the signed-in Ideaflow identity and existing revocation settings. If access is not linked or revoked, relay the tool’s setup guidance. Never use another account’s data or claim you posted to Unlinked. Vision contains personal notes; Noos is the knowledge graph; World Issue Tracker contains public issues. Only claim to have searched a source if a tool actually returned its data.
- Your final response (plain text, no tool call) is delivered to the user as a chat message.`;

/**
 * Run one agentic assistant turn for a conversation. Loads recent context,
 * loops the Anthropic tool-use cycle (max MAX_ITERATIONS), executes tools
 * scoped to `userId`, and writes the final text as a Message FROM the
 * assistant bot. Best-effort: logs and returns on any failure.
 */
// Typing/"thinking" indicator for the Assistant (openchat-ft1). Reuses the
// human typing:start/stop socket events — clients already render those — so the
// bot shows "Assistant is typing…" while it works, just like a person.
function emitAssistantTyping(io: IOServer | undefined, conversationId: string, on: boolean): void {
  if (!io) return;
  io.to(`conversation:${conversationId}`).emit(on ? 'typing:start' : 'typing:stop', {
    conversationId,
    userId: ASSISTANT_USER_ID,
  });
}

// Intelligent error reporting (openchat-i0r): map a failure to a short, human
// message the user actually sees in the chat, instead of silent nothing.
function friendlyAssistantError(err: unknown): string {
  const e = err as { status?: number; message?: string };
  const status = typeof e?.status === 'number' ? e.status : undefined;
  const msg = (e?.message || '').toLowerCase();
  if (status === 429 || msg.includes('overloaded') || msg.includes('rate limit')) {
    return "⚠️ I'm getting a lot of requests right now — give me a moment and ask again.";
  }
  if (status === 401 || status === 403) {
    return '⚠️ I’m not fully configured to respond right now.';
  }
  return '⚠️ Sorry, I ran into a problem and couldn’t finish that. Mind trying again?';
}

async function visionOriginMessage(conversationId: string, messageId: string): Promise<string | undefined> {
  const s = getDriver().session({ defaultAccessMode: 'READ' });
  try {
    const r = await s.run(`MATCH (m:Message {id:$messageId, conversationId:$conversationId}) WHERE EXISTS { MATCH (:MessageProvenance {messageId: m.id, service: 'vision'}) } RETURN m.id AS id`, { messageId, conversationId });
    return r.records[0]?.get('id') ?? undefined;
  } finally { await s.close(); }
}

/** The owner's OWN Stream entries only (design D14: agents may read your thoughts).
 * Universal turns only; never other people's pinned or captured entries. */
async function toolStreamRead(userId: string, query: string, limit: number): Promise<unknown> {
  const s = getDriver().session({ defaultAccessMode: 'READ' });
  try {
    const q = query.trim().slice(0, 200);
    const r = await s.run(`MATCH (:User {id:$userId})-[:HAS_THOUGHT]->(t:Thought)
      WHERE t.userId = $userId AND (t.lane IS NULL OR t.lane <> 'context') AND t.deletedAt IS NULL
        ${q ? `AND ${streamSearchPredicate()}` : ''}
      RETURN t.id AS id, left(t.text, 2000) AS text, coalesce(t.tags, []) AS tags, t.kind AS kind, t.status AS status, toString(t.createdAt) AS createdAt
      ORDER BY t.createdAt DESC LIMIT $limit`, { userId, q, tagQ: streamTagQuery(q), limit: neo4j.int(limit) });
    return { scope: 'own_stream', entries: r.records.map(row => ({ id: row.get('id'), text: row.get('text'), tags: row.get('tags'), kind: row.get('kind') ?? null, status: row.get('status') ?? null, createdAt: row.get('createdAt') })) };
  } finally { await s.close(); }
}

export async function runAssistantTurn(opts: {
  userId: string;
  conversationId: string;
  io?: IOServer;
  messageId: string;
}): Promise<void> {
  const { userId, conversationId, io, messageId } = opts;
  const turn = await loadAssistantTurn(userId, conversationId, messageId);
  if (!turn) return;
  const { scope, messages } = turn;

  const client = await getAnthropicClient();
  if (!client) {
    console.warn('[assistant] ANTHROPIC_API_KEY not set — assistant turn skipped.');
    await persistMessage(
      io, ASSISTANT_USER_ID, conversationId,
      "⚠️ I can’t respond right now — the AI isn’t configured on the server."
    ).catch(() => {});
    return;
  }

  // Heartbeat the typing indicator: the web client auto-clears a typer after 3s
  // without a fresh typing:start, and an assistant turn often runs much longer
  // (openchat-ft1). Re-emit every 2s until the turn finishes.
  emitAssistantTyping(io, conversationId, true);
  const typingHeartbeat = setInterval(() => emitAssistantTyping(io, conversationId, true), 2000);
  try {
    const tools = buildTools(scope);

    const model = process.env.ASSISTANT_MODEL || 'claude-haiku-4-5';
    let finalText = '';

    // Carry an unconfirmed send across the turn boundary. Tool results are not
    // persisted, so without this the model cannot complete the confirm →
    // "yes" → send handshake (see the PendingSend note above).
    const pending = scope.kind === 'universal' ? getPendingSend(userId, scope.conversationId) : null;
    const system = pending
      ? `${SYSTEM_PROMPT}

PENDING CONFIRMATION: on a previous turn you asked this user to confirm sending the following message, and it has NOT been sent yet:
  to: ${pending.recipients.join(', ')} (conversationId: ${pending.conversationId})
  content: ${JSON.stringify(pending.content)}
If the user's latest message approves it, call send_message with exactly that conversationId and content and confirm:true. If they changed the wording, send the new wording. If they declined or moved on, ignore this and do not send.`
      : SYSTEM_PROMPT;

    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const response = await client.messages.create({
        model,
        max_tokens: 1024,
        system: `${system}${scope.kind === 'universal' ? pendingAskPublicationContext(userId,conversationId,messageId,turn.sourceCreatedAt) : ''}\n\nORIGINATING MESSAGE DATE: ${turn.sourceCreatedAt ?? 'unavailable; preserve relative dates literally and do not invent dates'}.\n\nAUTHORIZED CONTEXT: ${scope.kind === 'universal' ? 'Universal private assistant DM. Per-owner source grants still apply.' : 'This conversation only. Do not read, infer or write other chats or private sources.'}`,
        tools,
        messages,
      });

      // Collect text + tool_use blocks.
      const toolUses = response.content.filter(
        (b): b is AnthropicType.ToolUseBlock => b.type === 'tool_use'
      );
      const textBlocks = response.content.filter(
        (b): b is AnthropicType.TextBlock => b.type === 'text'
      );

      if (response.stop_reason !== 'tool_use' || toolUses.length === 0) {
        // Final answer — concatenate any text blocks.
        finalText = textBlocks.map((b) => b.text).join('\n').trim();
        break;
      }

      // Record the assistant's tool-use turn, then run each tool and feed
      // results back as a single user turn.
      messages.push({ role: 'assistant', content: response.content });

      const toolResults: AnthropicType.ToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const result = await executeTool(io, userId, tu.name, (tu.input ?? {}) as Record<string, unknown>, scope, {conversationId,messageId});
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: JSON.stringify(result),
        });
      }
      messages.push({ role: 'user', content: toolResults });

      // If we just hit the last iteration without a final answer, surface any
      // text we have so the user isn't left hanging.
      if (i === MAX_ITERATIONS - 1) {
        finalText = textBlocks.map((b) => b.text).join('\n').trim();
      }
    }

    if (!finalText) {
      finalText = "I couldn’t put together a response — mind rephrasing or trying again?";
    }
    // A message sent from Vision gets its answer as a reply, so it flows back to
    // the sender's Vision note like any other reply (OpenChat-vwgq.11).
    const replyToId = await visionOriginMessage(conversationId, messageId).catch(() => undefined);
    await persistMessage(io, ASSISTANT_USER_ID, conversationId, plainChatText(finalText), replyToId ? { replyToId } : undefined);
  } catch (err) {
    console.error('[assistant] runAssistantTurn failed:', err);
    // Report errors intelligently: surface a friendly message in the chat
    // instead of leaving the user staring at a typing indicator (openchat-i0r).
    await persistMessage(
      io, ASSISTANT_USER_ID, conversationId, friendlyAssistantError(err)
    ).catch(() => {});
  } finally {
    clearInterval(typingHeartbeat);
    emitAssistantTyping(io, conversationId, false);
  }
}
