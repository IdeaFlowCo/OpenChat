import { getDeliveryReportsEnabled } from '../services/deliveryReportPreference';
import type {Offer as BeeperWriteOffer} from '../services/beeper/writeProtocol.mjs';
import { ApiError, errorFromResponse } from './errors';
export { ApiError } from './errors';
import { authenticatedRequestLease } from './authenticatedRequest';
import type { HostedContextPreferences, HostedContextRequest } from '../types/contextHosted';
import { isUnlinkedEmbed } from '../services/unlinkedEmbed';
/**
 * OpenChat API client for React Native.
 *
 * Mirrors the surface area of client/src/api.ts in the web client, but
 * adapted for React Native (no DOM, no localStorage — uses AsyncStorage,
 * and io() with explicit URL + transports).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { resolveOpenChatUrl } from './openChatUrl';

/**
 * Token storage strategy (OpenChat-ghr):
 *  - The JWT lives in SecureStore (iOS Keychain / Android Keystore) so it
 *    survives app uninstall reasonably AND is encrypted at rest.
 *  - The User profile cache still lives in AsyncStorage — it's not a secret
 *    and we want it readable from non-async code paths.
 *
 * Migration: on first read after upgrade, if the JWT is in AsyncStorage but
 * NOT in SecureStore, copy it over and delete the old key. Idempotent.
 */
const SECURE_TOKEN_KEY = 'openchat_jwt_v1';

async function getTokenFromAnywhere(): Promise<string | null> {
  // Prefer SecureStore.
  try {
    const t = await SecureStore.getItemAsync(SECURE_TOKEN_KEY);
    if (t) return t;
  } catch {
    // SecureStore can fail on emulators that lack the keychain — fall through.
  }
  // Migration: legacy AsyncStorage token.
  try {
    const legacy = await AsyncStorage.getItem(TOKEN_KEY);
    if (legacy) {
      try {
        await SecureStore.setItemAsync(SECURE_TOKEN_KEY, legacy);
        await AsyncStorage.removeItem(TOKEN_KEY);
      } catch {
        // If we can't promote to SecureStore, keep using AsyncStorage so the
        // user doesn't get logged out on a device where SecureStore is broken.
      }
      return legacy;
    }
  } catch {
    /* unreadable storage */
  }
  return null;
}

async function setTokenSecurely(token: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(SECURE_TOKEN_KEY, token);
    // Defensive: nuke any lingering legacy copy.
    try { await AsyncStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  } catch {
    // SecureStore failure — fall back to AsyncStorage so login still works.
    try { await AsyncStorage.setItem(TOKEN_KEY, token); } catch { /* ignore */ }
  }
}

async function clearTokenEverywhere(): Promise<void> {
  try { await SecureStore.deleteItemAsync(SECURE_TOKEN_KEY); } catch { /* ignore */ }
  try { await AsyncStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export const OPENCHAT_URL = resolveOpenChatUrl(
  process.env.EXPO_PUBLIC_OPENCHAT_URL,
  typeof window !== 'undefined' ? window.location?.origin : undefined,
);
export const NOOS_URL =
  process.env.EXPO_PUBLIC_NOOS_URL || 'https://globalbr.ai';

const TOKEN_KEY = 'openchat_token';
const USER_KEY = 'openchat_user';

export interface User {
  id: string;
  email?: string;
  name?: string;
  presenceStatus?: string;
  statusMessage?: string;
  profileStatus?: { text?: string | null; emoji?: string | null; updatedAt?: string } | null;
  lastSeenAt?: string;
  avatarUrl?: string;
  onboardedAt?: string;
  discoveryMode?: 'name' | 'email_only' | 'hidden';
  /** True for AI / agent users (picortex, future agents). Surface as a badge. */
  isBot?: boolean;
  /** Count of conversations the requesting user shares with this candidate. */
  sharedConversations?: number;
  openUserDirectoryEnabled?: boolean;
  /** Their card fields (headline, links), from the contact profile; sent to accepted friends only. */
  card?: StrangerCard;
}

export interface Participant {
  user: User;
  role?: 'owner' | 'member';
}

export type CommunityRole = 'owner' | 'admin' | 'member';
export interface CommunitySummary {
  id: string;
  name: string;
  description: string;
  role: CommunityRole;
  announcementsId: string;
  memberCount: number;
  state?: 'active' | 'archived';
}
export interface CommunityDetail extends CommunitySummary {
  groups: Array<{ id: string; title: string; joined: boolean }>;
  members: Array<{ id: string; name: string; role: CommunityRole }>;
}

export interface Conversation {
  id: string;
  title?: string | null;
  type: 'direct' | 'group';
  communityKind?: 'announcements' | null;
  communityId?: string | null;
  unlinkedGroupId?: string | null;
  /** Authoritative caller-specific announcement posting permission. */
  canPost?: boolean;
  participants?: Participant[];
  /** Caller-specific unread total returned by GET /api/chat/conversations. */
  unreadCount?: number;
  lastMessagePreview?: string;
  lastMessageAt?: string;
  /** Latest message summary returned by the conversation-list endpoint. */
  lastMessage?: Partial<Message> & Pick<Message, 'senderId'>;
  updatedAt?: string;
  createdAt?: string;
  /** The chat's emoji send button (OpenChat-3aiu); clients default when unset. */
  quickEmoji?: string | null;
}

/** Aggregated reaction summary for one plain or semantic reaction bucket. */
export interface ReactionSummary {
  emoji: string;
  count: number;
  byMe: boolean;
  /**
   * Semantic kind tag (openchat-reaction-kind). Plain reactions omit this.
   * 'filed' = a bot's filed-receipt whose `href` links to the KB page it
   * created; clients render kind reactions as a tappable link.
   */
  kind?: string | null;
  /** Target URL for a kind reaction (e.g. the filed KB page). */
  href?: string | null;
}

/** Open Graph / Twitter card preview data (OpenChat-hq2). */
export interface LinkPreview {
  url: string;
  title?: string | null;
  description?: string | null;
  image?: string | null;
  siteName?: string | null;
  fetchedAt: string;
}

export type WebsiteAnswer = { status: 'unreadable' | 'insufficient' } | { status: 'answered'; answer: string; quote: string; url?: string };
export type WebsiteReview = { status: 'unverified' } | { status: 'verified'; name: string; domain: string; host: string; content: string; token: string };

export interface Message {
  /** Local-only delivery state, removed when replaced by the server message. */
  _delivery?: 'queued' | 'sending' | 'failed';
  assistantScope?: 'conversation' | 'universal';
  /** Client-only: upload progress or the reason a queued send failed. */
  _deliveryDetail?: string;
  _failed?: boolean;
  id: string;
  content: string;
  senderId: string;
  conversationId: string;
  messageType?: string;
  /** Structured system card metadata. cardPayload is JSON encoded by the server. */
  cardKind?: string;
  cardPayload?: string;
  createdAt: string;
  editedAt?: string;
  /** Set when the message has been soft-deleted. */
  deletedAt?: string;
  sender?: { id: string; name?: string; email?: string; avatarUrl?: string; isBot?: boolean };
  /** ID of the message this message is replying to (OpenChat-uxj).
   *  Server support is a follow-up ticket; field is passed through on send
   *  and stored locally on optimistic messages. */
  replyToId?: string;
  /** Embedded snapshot of the quoted message for rendering the reply header. */
  replyTo?: {
    id: string;
    content: string;
    senderId: string;
    sender?: { id: string; name?: string; email?: string };
  };
  /** Aggregated reactions, including optional semantic kind receipts. */
  reactions?: ReactionSummary[];
  /** Image attachments (OpenChat-6bg). */
  attachments?: Attachment[];
  /** User IDs mentioned in this message via @-mentions (OpenChat-0jy). */
  mentions?: string[];
  /** Open Graph link preview cards (OpenChat-hq2). */
  linkPreviews?: LinkPreview[];
  /** Forwarding fields (OpenChat-hhc). Set when this message was forwarded. */
  forwardedFromMessageId?: string;
  forwardedFromSenderId?: string;
  /** Display-name snapshot of the original sender at forward time. */
  forwardedFromSenderName?: string;
  /** Auto-generated transcript of a voice message (OpenChat-4jn).
   *  Present on history load, and updated live via the `message:transcript`
   *  socket event. */
  transcript?: string;
  /** Owner-approved automatic reply sent by personal Secretary mode. */
  viaSecretary?: boolean;
  /** Answer from the author's built-in OpenChat agent (labelled; not written by the person). */
  viaProfileAgent?: boolean;
  /** Sent by an auto-response rule, or an agent draft the owner approved. */
  viaAutoResponse?: boolean;
  autoResponseApproved?: boolean;
  /** Hold-to-grow size (1..4) of an emoji-only message (OpenChat-3aiu). */
  emojiSize?: number | null;
  /** Originating service for messages sent from elsewhere; 'vision' = sent from Vision. */
  provenanceService?: string | null;
  /** Server-stamped from the sending credential: 'agent' when an agent key,
   * the Ideaflow connector or a connector delegation sent it for the sender. */
  sentByKind?: 'agent' | null;
  sentByVia?: 'agent_key' | 'connector' | 'delegation' | null;
  sentByAgentName?: string | null;
}

export interface DroppedMessageSend {
  success: true;
  dropped: true;
}

export function isDroppedMessageSend(value: Message | DroppedMessageSend): value is DroppedMessageSend {
  return 'dropped' in value && value.dropped === true;
}

export type AgentIntentKind = 'ask' | 'offer';
export type AgentIntentStatus = 'active' | 'paused' | 'withdrawn' | 'connected';
export type AgentMatchStatus = 'pending' | 'awaiting_other' | 'closed' | 'connected';

export interface AgentIntent {
  id: string;
  ownerUserId: string;
  kind: AgentIntentKind;
  terms: string;
  details: string | null;
  status: AgentIntentStatus;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Privacy-safe, per-viewer match projection returned by the REST API. */
export interface AgentMatch {
  id: string;
  status: AgentMatchStatus;
  ownIntent: Pick<AgentIntent, 'id' | 'kind' | 'terms'>;
  otherKind: AgentIntentKind;
  otherTerms: string;
  createdAt: string;
  updatedAt: string;
  conversationId?: string;
  alreadyResolved?: boolean;
  matchType?: 'complementary' | 'reciprocal' | 'shared_goal' | null;
  score?: number | null;
}

export type MatchingMode = 'fulfillment' | 'reciprocal' | 'shared_goal';
export type ExperienceMode = 'enhanced' | 'simple';

export interface StoryAudience {
  userIds: string[];
  conversationIds: string[];
}

export interface IntentDraft {
  id: string;
  ownerUserId: string;
  goal: string | null;
  seeks: string[];
  brings: string[];
  matchingMode: MatchingMode;
  openToCollaborators: boolean;
  details: string | null;
  source: string;
  provenance: Record<string, unknown> | null;
  confidence: number | null;
  state: 'pending' | 'dismissed' | 'activated';
  activatedIntentId?: string | null;
  activatedStoryId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OwnedStory {
  id: string;
  ownerUserId: string;
  goal: string | null;
  seeks: string[];
  brings: string[];
  matchingMode: MatchingMode;
  openToCollaborators: boolean;
  text: string | null;
  humanVisible: boolean;
  agentSearchEnabled: boolean;
  /** True only when a separate, independently expiring quiet search was approved. */
  explicitQuietSearch: boolean;
  status: 'active' | 'paused' | 'withdrawn' | 'expired';
  audience: StoryAudience;
  storyExpiresAt: string | null;
  searchExpiresAt: string | null;
  intentId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FeedStory {
  id: string;
  author: { id: string; name: string | null };
  text: string;
  storyExpiresAt: string;
  createdAt: string;
}

export interface SocialPreferences {
  experienceMode: ExperienceMode;
  networkPaused: boolean;
  updatedAt: string | null;
}

export type SocialReviewItem =
  | { id: string; kind: 'draft'; priority: 'action' | 'soon'; title: string; draft: Pick<IntentDraft, 'id' | 'goal' | 'seeks' | 'brings' | 'confidence' | 'createdAt'> }
  | { id: string; kind: 'match'; priority: 'action' | 'soon'; title: string; match: AgentMatch }
  | { id: string; kind: 'expiring_story'; priority: 'action' | 'soon'; title: string; storyId: string; dueAt?: string };

export interface SecretaryAnswer {
  id: string;
  question: string;
  answer: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SecretaryConfig {
  enabled: boolean;
  answers: SecretaryAnswer[];
}

/** Single attachment — image, audio, or general file (OpenChat-6bg, OpenChat-xxc, OpenChat-85q.1). */
export interface Attachment {
  url: string;
  mimeType: string;
  /** For image attachments. */
  width?: number;
  height?: number;
  /** For audio attachments (OpenChat-xxc); 'file' for general documents (OpenChat-85q.1). */
  type?: 'audio' | 'file';
  durationMs?: number;
  /** Original filename and size — used to render the file card (OpenChat-85q.1). */
  filename?: string;
  sizeBytes?: number;
}

export interface CurrentUser {
  userId: string;
  email: string;
  name?: string;
  avatarUrl?: string;
  discoveryMode?: 'name' | 'email_only' | 'hidden';
  openUserDirectoryEnabled?: boolean;
}

let memToken: string | null = null;
let memUser: CurrentUser | null = null;

export async function getToken(): Promise<string | null> {
  if (memToken !== null) return memToken;
  if (isUnlinkedEmbed()) return null;
  const t = await getTokenFromAnywhere();
  memToken = t;
  return t;
}

export async function getUser(): Promise<CurrentUser | null> {
  if (memUser) return memUser;
  if (isUnlinkedEmbed()) return null;
  const u = await AsyncStorage.getItem(USER_KEY);
  if (!u) return null;
  try {
    memUser = JSON.parse(u);
    return memUser;
  } catch {
    return null;
  }
}

export async function setSession(token: string, user: CurrentUser): Promise<void> {
  memToken = token;
  memUser = user;
  if (isUnlinkedEmbed()) return;
  await setTokenSecurely(token);
  await AsyncStorage.setItem(USER_KEY, JSON.stringify(user));
}

export async function clearSession(): Promise<void> {
  memToken = null;
  memUser = null;
  if (isUnlinkedEmbed()) return;
  await clearTokenEverywhere();
  try { await AsyncStorage.removeItem(USER_KEY); } catch { /* ignore */ }
}

// Listener for global auth expiry. ChatProvider hooks this on mount so a
// 401 from any API call cascades into a clean sign-out + return to Login.
type AuthListener = () => void;
const authExpiredListeners: AuthListener[] = [];
export function onAuthExpired(fn: AuthListener): () => void {
  authExpiredListeners.push(fn);
  return () => {
    const i = authExpiredListeners.indexOf(fn);
    if (i >= 0) authExpiredListeners.splice(i, 1);
  };
}
function emitAuthExpired() {
  for (const fn of authExpiredListeners) {
    try { fn(); } catch { /* ignore listener errors */ }
  }
}

function discoveryProofHeaders(exactEmail?: string): RequestInit | undefined {
  return exactEmail ? { headers: { 'X-OpenChat-Discovery-Email': encodeURIComponent(exactEmail) } } : undefined;
}

export async function getAuthenticatedToken(): Promise<string | null> {
  const token = await getToken();
  await authenticatedRequestLease(token);
  return token;
}

export async function authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
  const token = await getToken();
  const check = await authenticatedRequestLease(token);
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
  if (token) headers.authorization = `Bearer ${token}`;
  const assertCurrent = async () => {
    if (token !== await getToken()) throw new Error('Chat session ended');
    await check();
  };
  await assertCurrent();
  const response = await fetch(url, { ...init, headers });
  await assertCurrent();
  return new Proxy(response, {
    get(target, key) {
      if (key === 'json' || key === 'text' || key === 'blob' || key === 'arrayBuffer' || key === 'formData') {
        return async () => {
          const result = await target[key]();
          await assertCurrent();
          return result;
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function getSessionIdentity(): Promise<User> {
  return timedRequest<User>('/api/auth/me', { identityProbe: true });
}

async function request<T>(
  path: string,
  init?: RequestInit & { auth?: boolean; expireAuthOnForbidden?: boolean; identityProbe?: boolean }
): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  const { expireAuthOnForbidden = true, identityProbe = false, auth = true, ...fetchInit } = init || {};
  let res: Response;
  if (identityProbe || !auth) {
    const token = identityProbe ? await getToken() : null;
    if (token) headers.authorization = `Bearer ${token}`;
    res = await fetch(`${OPENCHAT_URL}${path}`, { ...fetchInit, headers });
    if (identityProbe && token !== await getToken()) throw new Error('Chat session ended');
  } else {
    res = await authenticatedFetch(`${OPENCHAT_URL}${path}`, { ...fetchInit, headers });
  }
  if (!res.ok) {
    const failure = await errorFromResponse(res);
    if (res.status === 401 || (res.status === 403 && expireAuthOnForbidden)) {
      // Token is invalid / expired. Cascade to sign-out so the user isn't
      // stuck on a stale screen with no recovery. Caller still gets a typed
      // error (which it usually shouldn't try to display since the listener
      // already navigated us to Login).
      emitAuthExpired();
    }
    throw failure;
  }
  return (await res.json()) as T;
}

async function timedRequest<T>(path: string, init?: Parameters<typeof request>[1]): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try { return await request<T>(path, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function approvedPublication<T>(path: string, payload: object): Promise<T> {
  const preview = await request<{ approvalGrant: string }>(path, {
    method: 'POST',
    body: JSON.stringify({ ...payload, confirm: false }),
  });
  return request<T>(path, {
    method: 'POST',
    body: JSON.stringify({ ...payload, confirm: true, approvalGrant: preview.approvalGrant }),
  });
}

/**
 * Public Google OAuth client IDs (PROD). Safe to commit — these are public.
 *
 * GOOGLE_CLIENT_ID is the Web client (used by chat.globalbr.ai). NOT used on
 *   iOS — Google rejects custom-scheme redirect URIs on Web-type clients.
 * GOOGLE_IOS_CLIENT_ID is the iOS-type client created 2026-05-31. Bundle ID
 *   com.jacobcole.openchat. No client secret (PKCE). This is what
 *   expo-auth-session uses for the iOS sign-in flow.
 *
 * Override at build time via EXPO_PUBLIC_* env vars for dev / staging.
 */
export const GOOGLE_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID ||
  '874749606899-f2epm744j73anm2dnf59j6igehhlku0a.apps.googleusercontent.com';

export const GOOGLE_IOS_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID ||
  '874749606899-ajd7segoct156poo3gbeoefg3s349626.apps.googleusercontent.com';

/**
 * GOOGLE_ANDROID_CLIENT_ID — the Android-type OAuth client (package
 * com.jacobcole.openchat + the signing-cert SHA-1). REQUIRED for native
 * Android Google sign-in: Android rejects iOS/Web client IDs, so the OAuth
 * flow can't return to the app and strands the user on Google's homepage
 * (→ news). Create the client in the GCP console (Credentials → OAuth client →
 * Android) and set EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID. Until then it falls
 * back to the iOS client so builds don't break — but Android sign-in stays
 * broken until the real Android client is configured. (openchat — android-oauth)
 */
export const GOOGLE_ANDROID_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID || GOOGLE_IOS_CLIENT_ID;

/**
 * Exchange a Google authorization code for an OpenChat JWT + user. Hits the
 * SAME server endpoint the web client uses (`POST /api/auth/google/exchange`).
 * The server holds GOOGLE_CLIENT_SECRET and performs the actual token swap
 * with Google, then mints an OpenChat JWT.
 *
 * On success the session is persisted via setSession() — identical to the
 * loginWithPassword side-effect — so callers can then invoke
 * ChatProvider.bootstrapIfAuthed() to flip the navigator into the authed stack.
 */
export async function googleExchange(
  code: string,
  redirectUri: string
): Promise<{ user: CurrentUser; token: string }> {
  const res = await fetch(`${OPENCHAT_URL}/api/auth/google/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, redirectUri }),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error || j.message || text;
    } catch {
      /* not JSON */
    }
    throw new Error(`Google sign-in failed (${res.status}): ${msg}`);
  }
  const body = await res.json();
  const user: CurrentUser = {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
  };
  await setSession(body.token, user);
  return { user, token: body.token };
}

/**
 * Exchange a Google ID token for an OpenChat JWT + user. This is the iOS
 * native path — expo-auth-session/providers/google with the iOS clientId
 * returns the ID token directly (PKCE, no secret). We POST it to the
 * dedicated server endpoint which verifies against Google's certs and
 * MERGEs the user by email (same User node as the web flow lands on).
 */
export async function googleIdTokenExchange(
  idToken: string
): Promise<{ user: CurrentUser; token: string }> {
  const res = await fetch(`${OPENCHAT_URL}/api/auth/google/idtoken-exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error || j.message || text;
    } catch {
      /* not JSON */
    }
    throw new Error(`Google sign-in failed (${res.status}): ${msg}`);
  }
  const body = await res.json();
  const user: CurrentUser = {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
  };
  await setSession(body.token, user);
  return { user, token: body.token };
}

/**
 * Exchange an Apple identity token for an OpenChat JWT + user. (OpenChat-c08)
 * iOS-only — expo-apple-authentication returns the identityToken after the
 * native SIWA sheet completes. We POST it to the server which verifies against
 * Apple's JWKS and MERGEs the User by email (or appleSub for Hide My Email).
 */
export async function signInWithApple(
  identityToken: string,
  fullName: { givenName?: string | null; familyName?: string | null } | null,
  email: string | null
): Promise<{ user: CurrentUser; token: string }> {
  const res = await fetch(`${OPENCHAT_URL}/api/auth/apple/idtoken-exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identityToken, fullName, email }),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error || j.message || text;
    } catch {
      /* not JSON */
    }
    throw new Error(`Apple sign-in failed (${res.status}): ${msg}`);
  }
  const body = await res.json();
  const user: CurrentUser = {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
  };
  await setSession(body.token, user);
  return { user, token: body.token };
}

/**
 * Finish the web-only Ideaflow ID Authorization Code + PKCE flow. The server
 * holds the confidential client secret, verifies the ID token, links the
 * external issuer+subject pair, and returns an ordinary OpenChat session.
 */
export async function ideaflowExchange(
  code: string,
  codeVerifier: string,
  nonce: string,
): Promise<{ user: CurrentUser; token: string }> {
  const res = await fetch(`${OPENCHAT_URL}/api/auth/ideaflow/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier, nonce }),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const parsed = JSON.parse(text);
      msg = parsed.error || parsed.message || text;
    } catch {
      /* not JSON */
    }
    // Shown verbatim on the login page, so keep it readable: only the
    // account-linking conflict (409) carries specific, fixed server copy.
    throw new Error(res.status === 409 && msg
      ? msg
      : "Ideaflow sign-in didn't work. Please try again.");
  }

  const body = await res.json();
  const user: CurrentUser = {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
  };
  await setSession(body.token, user);
  return { user, token: body.token };
}

// Auth — uses Noos directly for now (mirrors what the web client does via SSO).
export async function loginWithPassword(
  email: string,
  password: string
): Promise<{ user: CurrentUser; token: string }> {
  const res = await fetch(`${NOOS_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error || j.message || text;
    } catch {
      /* not JSON */
    }
    throw new Error(`Login failed (${res.status}): ${msg}`);
  }
  const body = await res.json();
  const user: CurrentUser = {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
  };
  await setSession(body.accessToken, user);
  return { user, token: body.accessToken };
}

/**
 * Create a new account with email + password + name (Noos /api/auth/register),
 * then sign in. Gives users a path that doesn't depend on Google/Apple — needed
 * especially on Android where native Google sign-in requires extra setup.
 */
export async function registerWithPassword(
  email: string,
  password: string,
  name: string
): Promise<{ user: CurrentUser; token: string }> {
  const res = await fetch(`${NOOS_URL}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name }),
  });
  if (!res.ok) {
    const text = await res.text();
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error || j.message || text;
    } catch {
      /* not JSON */
    }
    throw new Error(`Sign-up failed (${res.status}): ${msg}`);
  }
  const body = await res.json();
  const user: CurrentUser = {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
  };
  await setSession(body.accessToken, user);
  return { user, token: body.accessToken };
}

/**
 * Search response shape — mirrors server/src/routes/chat.ts → GET /search.
 * Three buckets returned together so the UI can render one combined search
 * panel without three separate round-trips.
 */
export interface SearchMessageHit {
  id: string;
  content: string;
  conversationId: string;
  senderId: string;
  createdAt: string;
  sender?: Pick<User, 'id' | 'name' | 'email' | 'avatarUrl' | 'isBot'>;
  conversationTitle?: string | null;
  conversationType?: 'direct' | 'group';
}

export interface SearchConversationHit {
  id: string;
  title?: string | null;
  type: 'direct' | 'group';
  lastMessageAt?: string;
  lastMessagePreview?: string;
  participants?: Array<Pick<User, 'id' | 'name' | 'email' | 'avatarUrl' | 'isBot'>>;
}

export interface SearchResults {
  messages: SearchMessageHit[];
  conversations: SearchConversationHit[];
  contacts: User[];
}

// ── Thoughts (OpenChat-zi1) ───────────────────────────────────────────────────

export type ThoughtKind = 'fact' | 'decision' | 'commitment' | 'reminder' | 'observation';
export type ThoughtStatus = 'none' | 'open' | 'closed';
/** Who can see a message status: this chat (a pinned Stream capture) or only its owner. */
export type MessageStatusVisibility = 'chat' | 'private';
export interface MessageStatusValue { messageId: string; thoughtId: string | null; status: ThoughtStatus; visibility: MessageStatusVisibility }
export interface MessageStatusEntry { messageId: string; userId: string; userName: string; status: ThoughtStatus; visibility: MessageStatusVisibility; own: boolean; updatedAt?: string }
export interface AutoResponseSettings { profileAgentEnabled: boolean; /** False until the owner answers the one-time prompt. */ profileAgentDecided: boolean; available: boolean; spentMicros: number; capMicros?: number }
export interface AutoResponseRuleInput { enabled?: boolean; whenAway: boolean; fromUserIds: string[]; topics: string[]; action: 'reply' | 'agent'; replyText: string | null; delivery: 'draft' | 'send' }
export interface AutoResponseRule extends Required<AutoResponseRuleInput> { id: string; createdAt: string; updatedAt: string }
export interface AutoResponseDraft { id: string; conversationId: string; sourceMessageId: string; ruleId: string; text: string; action: 'reply' | 'agent'; senderName: string; sourceText: string; createdAt: string; expiresAt: string }

export interface Thought {
  id: string;
  text: string;
  kind: ThoughtKind;
  status: ThoughtStatus;
  createdAt: string;
  updatedAt: string;
  /** Tags extracted from the thought (e.g. hashtags). Rendered as chips. */
  tags?: string[];
  /** Source presence can be disclosed without granting access to source identifiers. */
  hasSourceMessage?: boolean;
  /** Source identifiers are returned only when the viewer belongs to the source chat. */
  sourceMessageId?: string | null;
  /** Private chat association; does not imply provenance or sharing. */
  scopeConversationId?: string | null;
  /** Provenance: the accessible source chat, if any. */
  sourceConversationId?: string | null;
  sourceConversationName?: string | null;
  /** Pin state (chat-scoped views). */
  pinned?: boolean;
  pinnedBy?: string | null;
  pinnedAt?: string | null;
  /** Author info — present on shared chat-scoped thoughts. */
  authorId?: string | null;
  authorName?: string | null;
  /** The viewer's own collapse preference; follows the entry into every Stream view. */
  collapsed?: boolean;
}

export type ContextWebhookRoutingStatus = 'ready' | 'hosted_precedence' | 'key_ineligible' | 'conversation_unavailable' | 'conflict' | 'server_disabled' | 'disabled';
export interface ContextWebhookSubscription { routingStatus: ContextWebhookRoutingStatus; id: string; conversationId: string; agentKeyId: string; url: string; enabled: boolean; createdAt: string; generation: number }
export type IntentionLifecycleState = 'open' | 'fulfilled' | 'withdrawn';
export interface ContextIntention {
  intentId: string; revision: number; lifecycleState: IntentionLifecycleState;
  searchStatus: AgentIntentStatus; contextOnly: boolean; kind: 'ask' | 'offer'; expiresAt?: string | null;
  goal: string; seeks: string[]; brings: string[];
  contextPosts: { postId: string; conversationId: string; conversationTitle: string; sourceRevision: number; sourceChanged: boolean; post: ContextPost }[];
  stories: OwnedStory[];
}
export type ConversationContentFilter = 'all' | 'context' | 'stream';
export type ConversationContentItem = {
  id: string;
  createdAt: string;
  visibility: 'conversation' | 'private';
  provenance: 'context' | 'pinned' | 'message_capture' | 'private_note';
  sourceAliases: string[];
} & ({ origin: 'context'; context: ContextPost } | { origin: 'stream'; thought: Thought });
export interface ConversationContentPage { contextAvailable?: boolean; items: ConversationContentItem[]; nextCursor?: string }

/** Chat-scoped thoughts payload (GET /api/thoughts/conversation/:id). */
export interface ConversationThoughts {
  /** Pinned to this conversation, any participant. */
  pinned: Thought[];
  /** Private captures owned by the caller plus shared inline-tag thoughts. */
  fromChat: Thought[];
}

export interface HashtagSuggestion {
  /** Lowercase tag name without the leading '#'. */
  tag: string;
  /** Whether the tag comes from my library, this chat, or both. */
  source: 'mine' | 'chat' | 'both';
  ownCount: number;
  chatCount: number;
  lastUsedAt: string;
}

// ── Agent key types (OpenChat-7c9) ────────────────────────────────────────────

export interface AgentKey {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  agentName?: string | null;
  agentVersion?: string | null;
  createdAt: string;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  revokedAt?: string | null;
  /** What this key may send as: 'agent' (labelled, free), 'choose' or 'me' (premium). */
  sendAsPolicy?: SendAsPolicy;
}

export type SendAsPolicy = 'agent' | 'choose' | 'me';

/** Owner-only record of a message an agent sent or edited, including ones sent as the owner. */
export interface AgentActivity {
  messageId: string;
  conversationId: string;
  conversationTitle: string | null;
  preview: string;
  via: 'agent_key' | 'connector' | 'delegation' | string;
  agentName: string;
  sendAs: 'agent' | 'me';
  action: 'send' | 'edit';
  at: string;
}

/** Returned from createAgentKey — includes the full plaintext key. */
export interface AgentKeyCreateResult {
  id: string;
  name: string;
  keyPrefix: string;
  key: string;
  scopes: string[];
  createdAt: string;
  expiresAt?: string | null;
}

export type ExportRangeKey = 'last_hour' | 'last_day' | 'last_week' | 'last_month' | 'all_time';

export const EXPORT_RANGE_OPTIONS: Array<{ key: ExportRangeKey; label: string; detail: string }> = [
  { key: 'last_hour', label: 'Last hour', detail: 'The latest messages and activity' },
  { key: 'last_day', label: 'Last day', detail: 'Everything from the past 24 hours' },
  { key: 'last_week', label: 'Last week', detail: 'The past 7 days' },
  { key: 'last_month', label: 'Last month', detail: 'The past 30 days' },
  { key: 'all_time', label: 'All time', detail: 'Your full available history' },
];

export interface JsonDownload {
  filename: string;
  text: string;
}

function filenameFromDisposition(value: string | null, fallback: string): string {
  if (!value) return fallback;
  const match = value.match(/filename="([^"]+)"/i) || value.match(/filename=([^;]+)/i);
  return match?.[1]?.trim() || fallback;
}

async function requestJsonDownload(path: string, fallbackFilename: string): Promise<JsonDownload> {
  const token = await getToken();
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await authenticatedFetch(`${OPENCHAT_URL}${path}`, { headers });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error || j.message || text;
    } catch {
      /* not JSON */
    }
    if (res.status === 401 || res.status === 403) emitAuthExpired();
    throw new ApiError(res.status, `${res.status}: ${msg}`, text);
  }
  return {
    filename: filenameFromDisposition(res.headers.get('content-disposition'), fallbackFilename),
    text,
  };
}

export interface ContextPost {
  intention?: { intentId: string; lifecycleState: IntentionLifecycleState; revision: number; sourceChanged: boolean };
  id: string;
  conversationId: string;
  authorId: string;
  author?: { id: string; name: string; avatarUrl?: string };
  agent?: { id: string; name: string };
  replyTo?: { id: string; text: string; author?: { id: string; name: string }; isDeleted?: boolean };
  text: string;
  kind: string; // 'note' | 'ask' | 'offer'
  lane: 'context';
  revision: number;
  createdAt: string;
  updatedAt: string;
  replyToId?: string;
  clientRequestId: string;
  isDeleted?: boolean;
}

export interface ListContextPostsResponse {
  posts: ContextPost[];
  nextCursor?: string;
}

/** AddMe card as a stranger sees it; never carries a user id. */
export interface StrangerCard {
  name: string;
  isBot: boolean;
  headline: string | null;
  avatarUrl: string | null;
  status: { text: string | null; emoji: string | null } | null;
  linkedIn: string | null;
  x: string | null;
  link: string | null;
}

export type FriendState = 'none' | 'incoming' | 'outgoing' | 'friends';
export interface FriendStatus { userId: string; state: FriendState; updatedAt: string | null }
export interface FriendRow extends FriendStatus { user: Pick<User, 'id' | 'name' | 'avatarUrl'> }
export interface FriendLists { friends: FriendRow[]; incoming: FriendRow[]; outgoing: FriendRow[] }

/** Private graph: the signed-in person's own notes and links about people. Only they ever see it. */
/** `list` (2026-11-05): an owner-private collection of people; members are its `contains` links. */
export type PrivateThingKind = 'person' | 'company' | 'idea' | 'project' | 'topic' | 'list';
export type PrivateNodeKind = 'user' | PrivateThingKind;
export type PrivateSubject = { kind: 'user' | 'thing'; id: string };
export interface PrivatePersonCard {
  important: boolean;
  cadenceDays: number | null;
  cadenceMode: 'fixed' | 'expanding';
  intervalDays: number | null;
  lastContactAt: string | null;
  nextDueAt: string | null;
}
export interface AgentPageContext { kind: 'person' | 'thing' | 'conversation' | 'page'; id?: string; label: string; includePrivate?: boolean }
export interface ProfileNoteSuggestion { id: string; kind: 'ask' | 'connection'; text: string; relation?: string; target?: { kind: PrivateThingKind; name: string }; evidence: string; duplicate?: boolean; similar?: boolean }
export interface ProfileNoteEdit { id: string; text?: string; relation?: string; target?: { kind: PrivateThingKind; name: string } }
export interface ProfileNoteReview { id: string; subject: PrivateSubject; note: PrivateNote; status: 'saved' | 'ready' | 'unavailable' | 'failed' | 'applied' | 'undone'; suggestions: ProfileNoteSuggestion[]; appliedIds: string[]; createdAt: string; appliedAt?: string; createdRecords?: { id: string; kind: 'ask' | 'connection'; suggestionId: string }[]; sourceNoteAvailable?: boolean }
/** A standing ask on a private card (stored as an overlay ask since 2026-11-03; `status` keeps the card's three words). */
export interface PrivateAsk { id: string; text: string; status: 'active' | 'paused' | 'closed'; askStatus?: OverlayAskStatus; needsRecheck?: boolean; sourceNoteId: string | null; reviewId: string | null; createdAt: string }
export type OverlayAskStatus = 'open' | 'fulfilled' | 'withdrawn' | 'stale';
export type OverlayAskHorizon = 'event' | 'short' | 'medium' | 'evergreen';
export type OverlayAskExposure = 'only_me' | 'this_chat' | 'friends' | 'public';
/** A party to an ask: you (`self`), or an end named as private links name them (an OpenChat person by user id, anything else by its saved id). */
export type OverlayAskParty = { kind: 'self' } | { kind: PrivateNodeKind | 'ask'; id: string; name: string; description?: string; unlinkedProfileId?: string };
export type OverlayAskPlacement = OverlayAskParty | { kind: 'conversation'; conversationId: string } | { kind: 'ref'; ref: string };
/**
 * An ask in the owner's people overlay (OpenChat-2fsy.1). Who cares
 * (`author`), who acts (`carrier`) and where it was placed (`placements`) are
 * separate facts; `fromMe` (you care) and `forMe` (on your stream, or you
 * carry it) follow. Only the owner ever sees it; `exposure` widens nothing yet.
 */
export interface OverlayAsk {
  publication?: { state: 'active' | 'revoked'; audienceKind: 'public' | 'people'; sourceRevision: number } | null;
  revision: number;
  id: string; text: string; authorParty: OverlayAskParty; author: string | null; own: boolean; asker: OverlayAskParty | null; sources?: { app: string; conversationId: string; messageId: string; itemIndex: number; sourceMessageId?: string | null; excerpt: string; assertion: string; audienceIntent: string | null; recordedAt: string }[]; carrier: OverlayAskParty | null; placements: OverlayAskPlacement[]; fromMe: boolean; forMe: boolean; horizon: OverlayAskHorizon; recheckAfter: string; needsRecheck: boolean; status: OverlayAskStatus;
  exposure: OverlayAskExposure; exposureConversationId: string | null;
  evidence: { quote: string | null; url: string | null; label: string | null; seenAt: string | null; noteId: string | null } | null;
  createdAt: string; updatedAt: string; closedAt: string | null; checkedAt: string | null; recordedBy: string | null; recordedVia: string | null; assertion: string | null;
}
export interface AskPublication { id: string; revision: number; sourceRevision: number; text: string; lifecycle: OverlayAskStatus; audienceKind: 'public' | 'people'; state: 'active' | 'revoked' }
export interface AskPublicationRequest { requestId: string; expectedAskRevision: number; expectedPublicationRevision: number | null; text: string; audience: { kind: 'public' | 'people'; targets: { kind: 'openchat_user'; id: string }[] }; confirm: boolean; approvalGrant?: string }
export interface AskPublicationPreview { text: string; lifecycle: string; audience: 'public' | 'people'; recipients: { userId: string; displayName: string }[] }
export interface PublishedAsk { id: string; revision: number; text: string; lifecycle: string; publishedAt: string; updatedAt: string; publisher: { userId: string; displayName: string }; audience: 'public' | 'shared_with_you' }
export interface PrivateNote { id: string; text: string; createdAt: string; updatedAt: string }
export interface PrivateLink { id: string; relation: string; direction: 'out' | 'in'; other: { kind: PrivateNodeKind; id: string; name: string }; createdAt: string }
export interface PrivatePersonOverlay { userId: string; person?: { id: string; name: string; avatarUrl: string | null }; card: PrivatePersonCard; notes: PrivateNote[]; links: PrivateLink[] }
/** `description` is the owner's one-line summary (server 2026-10-10; absent from older servers). */
export interface PrivateThing { id: string; kind: PrivateThingKind; name: string; description?: string | null }
export interface PrivateThingDetail extends PrivateThing { notes: PrivateNote[]; links: PrivateLink[] }
/** One person on a private list: `linkId` removes the membership; `member` is an OpenChat person (kind user) or a saved person. */
export interface PrivateListMember { linkId: string; member: { kind: PrivateNodeKind; id: string; name: string; unlinkedProfileId?: string }; addedAt: string; author: string | null; source: string | null }
export interface CatchUpPerson { userId: string; name: string; avatarUrl: string | null; important: boolean; nextDueAt: string; lastContactAt: string | null }
export type PrivateLinkTarget = { kind: 'user'; id: string } | { kind: PrivateThingKind; id?: string; name?: string };
// Imported chat mirrors (OpenChat-061g): the owner's private, read-only copies of chats from other networks.
export interface ImportedCoverage { asOf: string | null; method: string | null; earliestMessageAt: string | null; latestMessageAt: string | null; complete: boolean; note: string | null; sourceRowCounts?: { total: number; text: number | null; nonText: number | null } | null; lastImportAt: string | null; importCount: number }
export type BeeperReadKind = 'open' | 'refresh' | 'earlier';
export interface BeeperReadConnection {
  protocol?:'openchat.beeper.read.v1'|'openchat.beeper.imessage.read.v1';network?:'whatsapp'|'imessage';catalogueReportedAt?:string|null;catalogueEmpty?:boolean;
  id: string; accountKey: string; machineKey: string; deviceKey: string; expiresAt: string;
  state: string; heartbeatAt?: string | null; lastSuccessAt?: string | null; lastError?: string | null;
}
export interface BeeperCatalogueEntry {
  chatKey: string; title: string; chatType: 'direct' | 'group'; network?:'whatsapp'|'imessage'; lastActivityAt?: string | null;
  sourceReadAt?: string | null; receivedAt?: string | null; importedChatId?: string | null;
}
export interface BeeperReadJob {
  network?:'whatsapp'|'imessage';
  id: string; epoch: number; state: 'pending' | 'leased' | 'done' | 'failed' | 'cancelled';
  nextSequence: number; kind: BeeperReadKind; chatId?: string | null; createdAt?: string;
  lastBatchAt?: string | null; completedAt?: string | null; lastError?: string | null;
}
export interface BeeperPublicOffer {
  protocol: 'openchat.beeper.read.v1'|'openchat.beeper.imessage.read.v1'; network?:'imessage'; destination: 'https://chat.ideaflow.app'; connectionId: string;
  machineKey: string; deviceKey: string; accountKey: string; catalogueGrantId: string; relayTokenHash: string; relayBinding: string; ownerUserId: string; expiresAt: string;
}

export interface ImportedChatSummary { id: string; network: string; chatType: 'group' | 'direct'; title: string; coverage: ImportedCoverage; counts: { messages: number; participants: number; openAsks: number } }
export interface ImportedParticipantRef { participantId: string; label: string; displayName: string | null; isOwner: boolean }
export interface ImportedPerson extends ImportedParticipantRef { nameSource: 'contact' | 'push_name' | 'profile' | 'self_stated' | 'owner' | 'unknown'; membership?: 'current' | 'former' | 'unknown'; messageCount: number; firstMessageAt: string | null; lastMessageAt: string | null; factCount: number; askCount: number }
export interface ChatMemoryItem { id: string; category: 'links' | 'places' | 'dates' | 'bookings' | 'files' | 'tasks' | 'decisions' | 'saved' | 'hashtags'; label: string; url: string | null; sourceMessageIds: string[] }
export interface ChatMemory { items: ChatMemoryItem[]; scannedMessages: number; truncated: boolean }
export interface ImportedMessage { id: string; sourceMessageId: string; sentAt: string; kind: 'text' | 'media' | 'system' | 'deleted'; text: string | null; mediaType: string | null; edited: boolean; editedAt: string | null; originalText: string | null; deletedAtSource: string | null; replyToSourceMessageId: string | null; sender: ImportedParticipantRef | null }
export interface ImportedSourceExcerpt { sourceMessageId: string; sentAt: string | null; sender: ImportedParticipantRef | null; text: string | null; available: boolean }
export type ImportedAskStatus = 'open' | 'resolved' | 'withdrawn' | 'needs_review' | 'unknown';
export interface ImportedAsk { id: string; text: string; subject: ImportedParticipantRef | null; subjectLabel: string | null; reporter: ImportedParticipantRef | null; sourceStatus: ImportedAskStatus; ownerStatus: Exclude<ImportedAskStatus, 'unknown'> | null; status: ImportedAskStatus; stale: boolean; sources: ImportedSourceExcerpt[]; statusSources: ImportedSourceExcerpt[]; updatedAt: string }
export interface ImportedFact { id: string; text: string; stale: boolean; sources: ImportedSourceExcerpt[] }
export interface ImportedPersonProfile { chat: { id: string; title: string; network: string; coverage: ImportedCoverage }; person: ImportedPerson; facts: ImportedFact[]; asksAbout: ImportedAsk[]; asksReported: ImportedAsk[]; recentMessages: ImportedMessage[]; nameSources?: ImportedSourceExcerpt[] }
const importedChatPath = (chatId: string) => `/api/imported-chats/${encodeURIComponent(chatId)}`;
const privateSubjectPath = (subject: PrivateSubject) => `/api/private/${subject.kind === 'user' ? 'people' : 'things'}/${encodeURIComponent(subject.id)}`;

export interface AddMeCardSettings {
  showAvatar: boolean;
  showStatus: boolean;
  showHeadline: boolean;
  headline: string | null;
  showLinkedIn: boolean;
  linkedIn: string | null;
  showX: boolean;
  x: string | null;
  showLink: boolean;
  link: string | null;
}

export interface MyAddMeCard {
  token: string;
  settings: AddMeCardSettings;
  preview: StrangerCard;
}

/** Public URL for a card token: what the QR encodes. */
export function addMeCardUrl(token: string): string {
  return `${OPENCHAT_URL}/c/${token}`;
}

export type VisionSaveReceipt = {status:'saved'|'rejected'|'needs_auth'|'unavailable'|'uncertain';destinationId?:string;url?:string;reason?:string;recoveryAvailable?:boolean};
export type VisionSaveRequest = {destination:'vision';kind:'excerpt'|'answer'|'summary'|'note';title:string;body:string;sourceRefs:Array<{app:'openchat';conversationId:string;messageId:string;sourceDigest:string}>;visibility:'private';idempotencyKey:string;retryOf?:string};
export type VisionSaveReview = {status:'ready';sourceRefs:VisionSaveRequest['sourceRefs'];sourceContents:string[]} | {status:'rejected'|'unavailable';reason:string};
export const api = {
  reportPushDelivery: async (messageId: string, receipt: string, observation: 'native_foreground' | 'native_tap') => {
    const user = await getUser();
    if (!user || !await getDeliveryReportsEnabled(user.userId) || (await getUser())?.userId !== user.userId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await authenticatedFetch(`${OPENCHAT_URL}/api/client-logs/delivery/${encodeURIComponent(messageId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ receipt, observation }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  },
  connectVision: () => request<{status:string;approvalUrl?:string;confirmationCode?:string;reason?:string}>('/api/vision/connection',{method:'POST',body:'{}',expireAuthOnForbidden:false}),
  saveToVision: (input:VisionSaveRequest) => request<VisionSaveReceipt>('/api/vision/saves',{method:'POST',body:JSON.stringify(input),expireAuthOnForbidden:false}),
  reviewVisionSave: (input:VisionSaveRequest) => request<VisionSaveReview>('/api/vision/saves/review',{method:'POST',body:JSON.stringify(input),expireAuthOnForbidden:false}),
  // ── Context Lane ──────────────────────────────────────────────────────────
  listContextPosts: (conversationId: string, cursor?: string, limit?: number, kind?: string, search?: string) => {
    const params = new URLSearchParams();
    if (cursor) params.append('cursor', cursor);
    if (limit) params.append('limit', limit.toString());
    if (kind) params.append('kind', kind);
    if (search) params.append('search', search);
    const q = params.toString();
    const url = `/api/chat/conversations/${conversationId}/context` + (q ? `?${q}` : '');
    return request<ListContextPostsResponse>(url);
  },
  createContextPost: (conversationId: string, text: string, clientRequestId: string, kind?: string, replyToId?: string) =>
    request<ContextPost>(`/api/chat/conversations/${conversationId}/context`, { method: 'POST', body: JSON.stringify({ text, kind, clientRequestId, replyToId }) }),
  updateContextPost: (conversationId: string, postId: string, text: string, expectedRevision: number) =>
    request<ContextPost>(`/api/chat/conversations/${conversationId}/context/${postId}`, { method: 'PATCH', body: JSON.stringify({ text, expectedRevision }) }),
  deleteContextPost: (conversationId: string, postId: string) =>
    request<void>(`/api/chat/conversations/${conversationId}/context/${postId}`, { method: 'DELETE' }),

  // A Context permission change is a review error, not an expired human session.
  getHostedContextPreferences: () => request<HostedContextPreferences>('/api/chat/context-hosted/preferences', { expireAuthOnForbidden: false }),
  setHostedContextPreferences: (enabled: boolean) => request<HostedContextPreferences>('/api/chat/context-hosted/preferences', { method: 'PUT', body: JSON.stringify({ enabled }), expireAuthOnForbidden: false }),
  getHostedContextRequests: () => request<{ requests: HostedContextRequest[] }>('/api/chat/context-hosted/requests', { expireAuthOnForbidden: false }),
  getHostedContextRequest: (id: string) => request<HostedContextRequest>(`/api/chat/context-hosted/requests/${encodeURIComponent(id)}`, { expireAuthOnForbidden: false }),
  reviseHostedContextRequest: (id: string, input: { text?: string; privateText?: string }) => request<HostedContextRequest>(`/api/chat/context-hosted/requests/${encodeURIComponent(id)}/revise`, { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  publishHostedContextRequest: (id: string, input: { draftId: string; approvalDigest: string; text: string }) => request<HostedContextRequest>(`/api/chat/context-hosted/requests/${encodeURIComponent(id)}/publish`, { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  declineHostedContextRequest: (id: string) => request<HostedContextRequest>(`/api/chat/context-hosted/requests/${encodeURIComponent(id)}/decline`, { method: 'POST', body: '{}', expireAuthOnForbidden: false }),
  cancelHostedContextRequest: (id: string) => request<HostedContextRequest>(`/api/chat/context-hosted/requests/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}', expireAuthOnForbidden: false }),

  getContextWebhooks: () => request<{ available: boolean; subscriptions: ContextWebhookSubscription[] }>('/api/chat/context-webhooks', { expireAuthOnForbidden: false }),
  createContextWebhook: (input: { url: string; conversationId: string; agentKeyId: string; clientRequestId: string; consent: true }) => request<{ subscription: ContextWebhookSubscription; secret: string }>('/api/chat/context-webhooks', { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  deleteContextWebhook: (id: string) => request<{ deleted: boolean }>(`/api/chat/context-webhooks/${encodeURIComponent(id)}`, { method: 'DELETE', expireAuthOnForbidden: false }),

  getContextIntention: (intentId: string) => request<{ intention: ContextIntention }>(`/api/chat/context-intentions/${encodeURIComponent(intentId)}`, { expireAuthOnForbidden: false }),
  getContextIntentions: () => request<{ intentions: ContextIntention[] }>('/api/chat/context-intentions', { expireAuthOnForbidden: false }),
  trackContextIntention: (conversationId: string, postId: string, input: { sourceRevision: number; clientRequestId: string; intentId?: string }) => request<{ intention: ContextIntention }>(`/api/chat/conversations/${encodeURIComponent(conversationId)}/context/${encodeURIComponent(postId)}/intention`, { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  updateContextIntention: (intentId: string, input: { expectedRevision: number; lifecycleState: IntentionLifecycleState }) => request<{ intention: ContextIntention }>(`/api/chat/context-intentions/${encodeURIComponent(intentId)}`, { method: 'PATCH', body: JSON.stringify(input), expireAuthOnForbidden: false }),

  getConversationContent: (conversationId: string, options: { filter?: ConversationContentFilter; search?: string; cursor?: string; limit?: number } = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) if (value !== undefined && value !== '') query.set(key, String(value));
    return request<ConversationContentPage>(`/api/chat/conversations/${encodeURIComponent(conversationId)}/content?${query}`, { expireAuthOnForbidden: false });
  },

  getContextAgentPreferences: (keyId: string) => request<{ enabled: boolean }>(`/api/chat/context-agent/preferences?keyId=${encodeURIComponent(keyId)}`, { expireAuthOnForbidden: false }),
  setContextAgentPreferences: (keyId: string, enabled: boolean) => request<{ enabled: boolean }>('/api/chat/context-agent/preferences', { method: 'PUT', body: JSON.stringify({ keyId, enabled }), expireAuthOnForbidden: false }),
  askContactAgent: (input: { contactId: string; text: string; clientRequestId: string }) =>
    request<{ conversationId: string; post: ContextPost; queued: number }>('/api/chat/context-agent/ask-contact', {
      method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false,
    }),
  askContextAgents: (conversationId: string, postId: string) =>
    request<{ queued: number; available: number }>(`/api/chat/conversations/${conversationId}/context/${postId}/ask-agents`, { method: 'POST' }),
  reportContextPost: (conversationId: string, postId: string, reason: string) =>
    request<void>(`/api/chat/conversations/${conversationId}/context/${postId}/report`, { method: 'POST', body: JSON.stringify({ reason }) }),

  resolveUnlinkedRecipient: (profile: string) => request<
    { status: 'ready'; recipient: { id: string; name: string } } |
    { status: 'unclaimed'; name: string } | { status: 'unavailable' }
  >('/api/unlinked/recipient', { method: 'POST', body: JSON.stringify({ profile }) }),
  getMe: () => timedRequest<User>('/api/auth/me'),
  listCommunities: () => request<CommunitySummary[]>('/api/communities', { expireAuthOnForbidden: false }),
  getCommunity: (id: string) => request<CommunityDetail>(`/api/communities/${encodeURIComponent(id)}`, { expireAuthOnForbidden: false }),
  createCommunity: (name: string, description: string) => request<CommunitySummary>('/api/communities', { method: 'POST', body: JSON.stringify({ name, description }), expireAuthOnForbidden: false }),
  updateCommunity: (id: string, name: string, description: string) => request<CommunitySummary>(`/api/communities/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name, description }), expireAuthOnForbidden: false }),
  joinCommunity: (token: string) => request<CommunitySummary>('/api/communities/join', { method: 'POST', body: JSON.stringify({ token }), expireAuthOnForbidden: false }),
  createCommunityGroup: (id: string, title: string) => request<{ conversationId: string }>(`/api/communities/${encodeURIComponent(id)}/groups`, { method: 'POST', body: JSON.stringify({ title }), expireAuthOnForbidden: false }),
  linkCommunityGroup: (id: string, conversationId: string) => request<{ conversationId: string }>(`/api/communities/${encodeURIComponent(id)}/groups/link`, { method: 'POST', body: JSON.stringify({ conversationId, allowCommunityJoin: true }), expireAuthOnForbidden: false }),
  unlinkCommunityGroup: (id: string, conversationId: string) => request<void>(`/api/communities/${encodeURIComponent(id)}/groups/${encodeURIComponent(conversationId)}`, { method: 'DELETE', expireAuthOnForbidden: false }),
  joinCommunityGroup: (id: string, conversationId: string) => request<{ conversationId: string }>(`/api/communities/${encodeURIComponent(id)}/groups/${encodeURIComponent(conversationId)}/join`, { method: 'POST', expireAuthOnForbidden: false }),
  setCommunityMemberRole: (id: string, userId: string, role: CommunityRole) => request<void>(`/api/communities/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'PATCH', body: JSON.stringify({ role }), expireAuthOnForbidden: false }),
  removeCommunityMember: (id: string, userId: string) => request<void>(`/api/communities/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE', expireAuthOnForbidden: false }),
  createCommunityInvite: (id: string) => request<{ token: string }>(`/api/communities/${encodeURIComponent(id)}/invites`, { method: 'POST', expireAuthOnForbidden: false }),
  revokeCommunityInvites: (id: string) => request<void>(`/api/communities/${encodeURIComponent(id)}/invites`, { method: 'DELETE', expireAuthOnForbidden: false }),
  getConversations: () => request<Conversation[]>('/api/chat/conversations'),
  getConversation: (conversationId: string) =>
    request<Conversation>(`/api/chat/conversations/${conversationId}`),
  getMessageStatus: (id: string) => timedRequest<MessageStatusValue>(`/api/chat/message-status?messageId=${encodeURIComponent(id)}`, {expireAuthOnForbidden:false}),
  setMessageStatus: (id: string, status: ThoughtStatus, visibility?: MessageStatusVisibility) => timedRequest<MessageStatusValue>(`/api/chat/message-status?messageId=${encodeURIComponent(id)}`, {method:'PUT',body:JSON.stringify(visibility ? {status,visibility} : {status}),expireAuthOnForbidden:false}),
  getConversationMessageStatuses: (conversationId: string) => timedRequest<{conversationId:string;statuses:MessageStatusEntry[]}>(`/api/chat/message-status/conversation?conversationId=${encodeURIComponent(conversationId)}`),
  getMessages: (conversationId: string) =>
    request<{ messages: Message[]; hasMore: boolean }>(`/api/chat/conversations/${conversationId}/messages`),
  getMessagesBefore: (conversationId: string, before: string, limit = 50) =>
    request<{ messages: Message[]; hasMore: boolean }>(
      `/api/chat/conversations/${conversationId}/messages?before=${encodeURIComponent(before)}&limit=${limit}`
    ),
  askAboutWebsite: (input: { url: string | null; question: string; excerpt?: string }) =>
    request<WebsiteAnswer>('/api/chat/website-recipient/ask', { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  reviewWebsiteMessage: (input: { url: string; question: string }) =>
    request<WebsiteReview>('/api/chat/website-recipient/review', { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  sendWebsiteMessage: (token: string) =>
    request<Message>('/api/chat/website-recipient/send', { method: 'POST', body: JSON.stringify({ token, confirmed: true }), expireAuthOnForbidden: false }),
  sendMessage: (conversationId: string, content: string, attachments?: Attachment[], id?: string, replyToId?: string, emojiSize?: number | null, assistantScope?: 'conversation' | 'universal') =>
    timedRequest<Message | DroppedMessageSend>(`/api/chat/conversations/${conversationId}/messages`, {
      method: 'POST',
      expireAuthOnForbidden: false,
      // id: client-generated idempotency key shared with the socket path so a
      // WS-then-REST retry collapses to one row server-side (MERGE). OpenChat-60y.
      // replyToId: without it this fallback silently dropped a reply's parent
      // link whenever the socket send failed. See scout report 2.3.
      body: JSON.stringify({
        content,
        ...(attachments?.length ? { attachments } : {}),
        ...(id ? { id } : {}),
        ...(replyToId ? { replyToId } : {}),
        ...(assistantScope ? { assistantScope } : {}),
        ...(emojiSize ? { emojiSize } : {}),
      }),
    }),

  // ── Agent-network asks, offers, and quiet matches ───────────────────────
  publishIntent: (params: { kind: AgentIntentKind; terms: string; confirm: true; details?: string; expiresAt?: string }) =>
    request<{ intent: AgentIntent }>('/api/intents', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  listIntents: async () => (await request<{ intents: AgentIntent[] }>('/api/intents')).intents,
  withdrawIntent: (id: string) =>
    request<{ intent: AgentIntent }>(`/api/intents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'withdrawn' }),
    }),
  listMatches: async () => (await request<{ matches: AgentMatch[] }>('/api/matches')).matches,
  respondToMatch: async (id: string, decision: 'approve' | 'decline') =>
    (await request<{ match: AgentMatch }>(`/api/matches/${encodeURIComponent(id)}/respond`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    })).match,
  createIntentDraft: (params: {
    goal?: string;
    seeks?: string[];
    brings?: string[];
    matchingMode?: MatchingMode;
    openToCollaborators?: boolean;
    details?: string;
    source?: string;
    provenance?: Record<string, unknown>;
    confidence?: number;
  }) => request<{ draft: IntentDraft }>('/api/intent-drafts', {
    method: 'POST',
    body: JSON.stringify(params),
  }),
  listIntentDrafts: async () =>
    (await request<{ drafts: IntentDraft[] }>('/api/intent-drafts')).drafts,
  updateIntentDraft: (id: string, params: Partial<Pick<IntentDraft,
    'goal' | 'seeks' | 'brings' | 'matchingMode' | 'openToCollaborators' | 'details'
  >> & { state?: 'dismissed' }) => request<{ draft: IntentDraft }>(
    `/api/intent-drafts/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify(params) },
  ),
  activateIntentDraft: (id: string, params: {
    confirm: true;
    quietSearch?: { enabled: boolean; expiresAt?: string; audience?: StoryAudience };
    story?: { enabled: boolean; text?: string; expiresAt?: string; audience?: StoryAudience };
    closeOnConnect?: boolean;
  }) => approvedPublication<{ draft: IntentDraft; story?: OwnedStory | null; intent?: AgentIntent | null }>(
    `/api/intent-drafts/${encodeURIComponent(id)}/activate`,
    params,
  ),
  /** Stories you may see; pass `authorId` for one person's (their profile). */
  listStoryFeed: async (authorId?: string) =>
    (await request<{ stories: FeedStory[] }>(`/api/stories/feed${authorId ? `?author=${encodeURIComponent(authorId)}` : ''}`)).stories,
  listMyStories: async () =>
    (await request<{ stories: OwnedStory[] }>('/api/stories/mine')).stories,
  createStory: (params: {
    confirm: true;
    kind?: AgentIntentKind;
    goal?: string;
    seeks?: string[];
    brings?: string[];
    matchingMode?: MatchingMode;
    openToCollaborators?: boolean;
    text: string;
    audience: StoryAudience;
    storyExpiresAt: string;
    quietSearch?: { enabled: boolean; expiresAt?: string; audience?: StoryAudience };
    closeOnConnect?: boolean;
  }) => approvedPublication<{ story: OwnedStory; intent?: AgentIntent | null }>('/api/stories', params),
  updateStory: (id: string, params: { status?: 'active' | 'paused' | 'withdrawn'; storyExpiresAt?: string }) =>
    request<{ story: OwnedStory }>(`/api/stories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(params),
    }),
  respondToStory: (id: string, message: string) =>
    approvedPublication<{ conversationId: string; message: Message }>(
      `/api/stories/${encodeURIComponent(id)}/respond`, { message },
    ),
  getSocialPreferences: () => request<SocialPreferences>('/api/social/preferences'),
  updateSocialPreferences: (params: Partial<Pick<SocialPreferences, 'experienceMode' | 'networkPaused'>>) =>
    request<SocialPreferences>('/api/social/preferences', {
      method: 'PATCH',
      body: JSON.stringify(params),
    }),
  getSocialReview: (cursor?: string) => request<{ items: SocialReviewItem[]; hasMore: boolean }>(
    `/api/review${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
  ),
  /** Idempotently create or return the caller's private OpenChat Agent conversation. */
  ensureAssistant: () =>
    request<Conversation>('/api/assistant/ensure', { method: 'POST' }),

  /**
   * Request a presigned PUT URL for an image upload. (OpenChat-6bg)
   * Returns { putUrl, getUrl, key } — putUrl is the presigned GCS URL,
   * getUrl is the public-read download URL to store on the message.
   */
  presignAttachment: (params: { filename: string; mimeType: string; sizeBytes: number }) =>
    request<{ putUrl: string; getUrl: string; key: string }>('/api/chat/attachments/presign', {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  getContacts: (q?: string, pagination?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (pagination?.limit) qs.set('limit', String(pagination.limit));
    if (pagination?.offset) qs.set('offset', String(pagination.offset));
    const suffix = qs.toString();
    return request<User[]>(`/api/chat/contacts${suffix ? `?${suffix}` : ''}`);
  },
  createConversation: (participantIds: string[], title?: string, type: 'direct' | 'group' = 'direct') =>
    request<Conversation>('/api/chat/conversations', {
      method: 'POST',
      body: JSON.stringify({ participantIds, title, type }),
    }),
  renameConversation: (conversationId: string, title: string) =>
    request<Conversation>(`/api/chat/conversations/${conversationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  /** Set (or reset with null) the chat's emoji send button (OpenChat-3aiu). */
  setConversationQuickEmoji: (conversationId: string, quickEmoji: string | null) =>
    request<Conversation>(`/api/chat/conversations/${conversationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ quickEmoji }),
    }),
  addParticipant: (conversationId: string, userId: string) =>
    request<Conversation>(`/api/chat/conversations/${conversationId}/participants`, {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
  removeParticipant: (conversationId: string, userId: string) =>
    request<{ ok: boolean }>(`/api/chat/conversations/${conversationId}/participants/${userId}`, {
      method: 'DELETE',
    }),
  /**
   * Register the Expo native push token for this device. Server upserts a
   * NativePushToken keyed by (userId, platform). Returns 204. (OpenChat-vg7)
   * Bypasses request<T>() because the response has no body.
   */
  registerNativePushToken: async (token: string, platform: 'ios' | 'android') => {
    const t = await getToken();
    const r = await authenticatedFetch(`${OPENCHAT_URL}/api/push/register-native`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(t ? { authorization: `Bearer ${t}` } : {}),
      },
      body: JSON.stringify({ token, platform }),
    });
    if (!r.ok) {
      const text = await r.text();
      throw new ApiError(r.status, `${r.status}: ${text}`, text);
    }
  },

  /** Deregister the Expo native push token for this device at logout. */
  deregisterNativePushToken: async (platform: 'ios' | 'android') => {
    const t = await getToken();
    const r = await authenticatedFetch(`${OPENCHAT_URL}/api/push/register-native`, {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        ...(t ? { authorization: `Bearer ${t}` } : {}),
      },
      body: JSON.stringify({ platform }),
    });
    if (!r.ok) {
      const text = await r.text();
      throw new ApiError(r.status, `${r.status}: ${text}`, text);
    }
  },

  /**
   * Combined search across messages, conversations, and contacts. Server
   * filters by the caller's participant access — no leaks. `q` must be at
   * least 2 chars (server returns empty buckets for shorter queries).
   */
  search: (params: {
    q: string;
    scope?: 'global' | 'conversation';
    conversationId?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams({ q: params.q });
    if (params.scope) qs.set('scope', params.scope);
    if (params.conversationId) qs.set('conversationId', params.conversationId);
    if (params.limit) qs.set('limit', String(params.limit));
    return request<SearchResults>(`/api/chat/search?${qs.toString()}`);
  },

  /**
   * Delete the authenticated user's account. Server replaces sent messages with
   * "Message deleted" and removes the User node. (OpenChat-nhy)
   */
  deleteAccount: () =>
    request<{ ok: boolean }>('/api/auth/me', { method: 'DELETE' }),

  /**
   * Submit user feedback. Server creates a World Issue Tracker issue under the
   * user's Ideaflow account (or anonymously when asked) and returns its URL
   * plus how it was posted (OpenChat-0xjt).
   */
  /** Web feedback widget: 15-minute create-issue-only WIT token, or { token: null } (anonymous). */
  witFeedbackToken: () =>
    request<{ token: string | null; expires_at?: number }>('/api/feedback/wit-token', {
      method: 'POST',
      body: '{}',
      expireAuthOnForbidden: false,
    }),

  submitFeedback: (message: string, context?: string, anonymous = false) =>
    request<{
      url: string;
      id?: string;
      postedAs?: 'account' | 'name_only' | 'anonymous';
      displayName?: string;
      note?: string;
    }>('/api/feedback', {
      method: 'POST',
      body: JSON.stringify({ message, context, anonymous }),
    }),

  /**
   * Check whether the current user has accepted the AI disclosure. (OpenChat-ds3)
   * Returns `{ acceptedAt: string | null }`.
   */
  getAiDisclosureStatus: () =>
    request<{ acceptedAt: string | null }>('/api/chat/ai-disclosure-status'),

  /**
   * Record acceptance of the AI disclosure. (OpenChat-ds3)
   * Returns `{ acceptedAt: string }`.
   */
  acceptAiDisclosure: () =>
    request<{ acceptedAt: string }>('/api/chat/ai-disclosure-accept', { method: 'POST' }),

  // ── Block / unblock / list (OpenChat-46p) ───────────────────────────────

  /**
   * Block a user by their userId. Conversation with that user will be removed
   * from the caller's conversation list server-side.
   * POST /api/chat/users/:id/block
   */
  blockUser: (userId: string) =>
    request<{ ok: boolean }>(`/api/chat/users/${userId}/block`, { method: 'POST' }),

  /**
   * Unblock a previously blocked user.
   * DELETE /api/chat/users/:id/block
   */
  unblockUser: (userId: string) =>
    request<{ ok: boolean }>(`/api/chat/users/${userId}/block`, { method: 'DELETE' }),

  /**
   * List all users blocked by the current user.
   * GET /api/chat/blocks → User[]
   */
  listBlocked: () =>
    request<User[]>('/api/chat/blocks'),

  // ── Edit / Delete messages (OpenChat-q9h) ───────────────────────────────────

  /**
   * Edit own message. Owner-only. Sets editedAt on the message.
   * PATCH /api/chat/messages/:id
   */
  editMessage: (messageId: string, content: string) =>
    request<Message>(`/api/chat/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
      expireAuthOnForbidden: false,
    }),

  /**
   * Soft-delete own message. Replaces content with "Message deleted".
   * DELETE /api/chat/messages/:id
   */
  deleteMessage: (messageId: string) =>
    request<Message>(`/api/chat/messages/${messageId}`, { method: 'DELETE', expireAuthOnForbidden: false }),

  // ── Reactions (OpenChat-7bd) ─────────────────────────────────────────────────

  /**
   * Add a reaction to a message (idempotent — re-adding same emoji is no-op).
   * POST /api/chat/messages/:id/reactions
   */
  addReaction: (messageId: string, emoji: string) =>
    request<{ reactions: ReactionSummary[] }>(`/api/chat/messages/${messageId}/reactions`, {
      method: 'POST',
      body: JSON.stringify({ emoji }),
      expireAuthOnForbidden: false,
    }),

  /**
   * Remove own reaction from a message.
   * DELETE /api/chat/messages/:id/reactions/:emoji
   */
  removeReaction: (messageId: string, emoji: string) =>
    request<{ reactions: ReactionSummary[] }>(
      `/api/chat/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`,
      { method: 'DELETE', expireAuthOnForbidden: false }
    ),

  // ── Read receipts (OpenChat-0nj) ────────────────────────────────────────

  /**
   * Mark the conversation as read by the current user. Returns `lastReadAt`
   * plus per-participant `readMap` and `onlineMap`.
   * PATCH /api/chat/conversations/:id/read
   */
  markRead: (conversationId: string) =>
    request<{
      ok: boolean;
      lastReadAt: string;
      readMap: Record<string, string | null>;
      onlineMap: Record<string, boolean>;
    }>(`/api/chat/conversations/${conversationId}/read`, { method: 'PATCH' }),

  // ── Mute / unmute conversation (OpenChat-aes) ───────────────────────────
  /**
   * Set this user's mute state on a conversation. mutedUntil is one of:
   *   - null       → unmute
   *   - 'always'   → mute indefinitely
   *   - Date       → mute until that point in time
   * Server persists on the PARTICIPATES_IN edge and respects it during
   * push-notification fanout (mentioned users break through mute).
   * PATCH /api/chat/conversations/:id/participants/me
   */
  setConversationMute: (conversationId: string, mutedUntil: Date | 'always' | null) => {
    const body =
      mutedUntil === null   ? { mutedUntil: null }
    : mutedUntil === 'always' ? { mutedUntil: 'always' as const }
    :                          { mutedUntil: mutedUntil.toISOString() };
    return request<{ conversationId: string; mutedUntil: string | null }>(
      `/api/chat/conversations/${conversationId}/participants/me`,
      { method: 'PATCH', body: JSON.stringify(body) }
    );
  },

  // ── Profile editing (OpenChat-tml) ──────────────────────────────────────

  /**
   * Update the current user's display name and/or status message.
   * PATCH /api/auth/me
   */
  updateProfile: (fields: {
    name?: string;
    statusMessage?: string;
  profileStatus?: { text?: string | null; emoji?: string | null; updatedAt?: string } | null;
    avatarUrl?: string;
    discoveryMode?: 'name' | 'email_only' | 'hidden';
    onboardingComplete?: boolean;
  }) =>
    request<{
      id: string;
      email: string;
      name?: string;
      statusMessage?: string;
  profileStatus?: { text?: string | null; emoji?: string | null; updatedAt?: string } | null;
      avatarUrl?: string;
      discoveryMode?: 'name' | 'email_only' | 'hidden';
      onboardedAt?: string;
    }>('/api/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(fields),
    }),

  // ── Personal Secretary (OpenChat-3kr.3.1) ───────────────────────────────
  getSecretary: () => request<SecretaryConfig>('/api/secretary'),
  setSecretaryEnabled: (enabled: boolean) =>
    request<{ enabled: boolean }>('/api/secretary', {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  createSecretaryAnswer: (fields: { question: string; answer: string }) =>
    request<SecretaryAnswer>('/api/secretary/answers', {
      method: 'POST',
      body: JSON.stringify(fields),
    }),
  updateSecretaryAnswer: (id: string, fields: { question: string; answer: string }) =>
    request<SecretaryAnswer>(`/api/secretary/answers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(fields),
    }),
  deleteSecretaryAnswer: (id: string) =>
    request<{ ok: boolean }>(`/api/secretary/answers/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // ── Built-in OpenChat agent and auto-responses ────────────────────────────
  /**
   * Ask the message author's built-in agent; its labelled answer is posted into the chat.
   * With agent "mine", your own agent answers about this thread instead (as tagging @agent does).
   */
  askProfileAgent: async (messageId: string, question?: string, agent?: 'mine') => {
    // The model call can take a while; a refusal must never sign the asker out.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      return await request<{ message: Message }>('/api/chat/agent-reply', { method: 'POST', body: JSON.stringify({ messageId, ...(question ? { question } : {}), ...(agent ? { agent } : {}) }), signal: controller.signal, expireAuthOnForbidden: false });
    } finally { clearTimeout(timer); }
  },
  /** Whether the message's author has turned on their agent (participants only). */
  getProfileAgentAvailability: (messageId: string, agent?: 'mine') =>
    timedRequest<{ enabled: boolean; available: boolean }>(`/api/chat/agent-reply/availability?messageId=${encodeURIComponent(messageId)}${agent ? '&agent=mine' : ''}`, { expireAuthOnForbidden: false }),
  getAutoResponseSettings: () => request<AutoResponseSettings>('/api/auto-responses/settings'),
  setProfileAgentEnabled: (profileAgentEnabled: boolean) =>
    request<{ profileAgentEnabled: boolean; available: boolean }>('/api/auto-responses/settings', { method: 'PUT', body: JSON.stringify({ profileAgentEnabled }) }),
  listAutoResponseRules: () => request<{ rules: AutoResponseRule[] }>('/api/auto-responses/rules'),
  createAutoResponseRule: (rule: AutoResponseRuleInput) =>
    request<{ rule: AutoResponseRule }>('/api/auto-responses/rules', { method: 'POST', body: JSON.stringify(rule) }),
  updateAutoResponseRule: (id: string, rule: Partial<AutoResponseRuleInput>) =>
    request<{ rule: AutoResponseRule }>(`/api/auto-responses/rules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(rule) }),
  deleteAutoResponseRule: (id: string) => request<void>(`/api/auto-responses/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listAutoResponseDrafts: (conversationId?: string) =>
    request<{ drafts: AutoResponseDraft[] }>(`/api/auto-responses/drafts${conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''}`),
  sendAutoResponseDraft: (id: string, text: string) =>
    request<{ message: Message }>(`/api/auto-responses/drafts/${encodeURIComponent(id)}/send`, { method: 'POST', body: JSON.stringify({ text }) }),
  discardAutoResponseDraft: (id: string) => request<void>(`/api/auto-responses/drafts/${encodeURIComponent(id)}/discard`, { method: 'POST' }),

  /**
   * Request a presigned PUT URL for an avatar image upload (OpenChat-x2s).
   * Reuses the same attachments/presign endpoint but is called from onboarding.
   * Returns { putUrl, getUrl, key }.
   */
  presignAvatar: (params: { filename: string; mimeType: string; sizeBytes: number }) =>
    request<{ putUrl: string; getUrl: string; key: string }>('/api/chat/attachments/presign', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  // ── Report message / user (OpenChat-wgl) ────────────────────────────────

  /**
   * Submit a report for a message or user.
   * POST /api/chat/reports
   * Body: { targetType, targetId, reason, freeform? }
   */
  submitReport: (params: {
    targetType: 'message' | 'user';
    targetId: string;
    reason: string;
    freeform?: string;
  }) =>
    request<{ ok: boolean }>('/api/chat/reports', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  // ── Reconnect catch-up (OpenChat-qz0) ───────────────────────────────────

  /**
   * Fetch all messages newer than `since` across every conversation the
   * current user participates in. Called on socket reconnect to recover
   * messages missed during a disconnect window.
   *
   * GET /api/chat/messages/since?since=<ISO>
   *
   * Returns `{ messages, truncated }`. When `truncated` is true, more than
   * 500 messages arrived during the gap — the caller should fall back to a
   * full `refreshConversations()` instead of trying to merge.
   */
  messagesSince: (since: string) =>
    request<{ messages: Message[]; truncated: boolean }>(
      `/api/chat/messages/since?since=${encodeURIComponent(since)}`
    ),

  // ── Group invite endpoints (OpenChat-240) ─────────────────────────────────

  /**
   * Create (or return active) invite for a group conversation. Owner-only.
   * POST /api/chat/conversations/:id/invites
   * Returns { token, url, expiresAt, usesLeft }.
   */
  createInvite: (
    conversationId: string,
    opts?: { expiresInDays?: number; maxUses?: number }
  ) =>
    // An Unlinked group's chat answers with the group's join link: no token, expiry or use count.
    request<{ token: string | null; url: string; expiresAt: string | null; usesLeft: number | null; managedBy?: 'unlinked' }>(
      `/api/chat/conversations/${conversationId}/invites`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      }
    ),

  /**
   * Pending intents
   */
  getEntryIntents: () =>
    request<any[]>('/api/entry-intents'),

  saveEntryIntent: (data: { clientIntentId: string; target: any; continuation: string }) =>
    request<{ id: string }>('/api/entry-intents', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  completeEntryIntent: (id: string) =>
    request<{ ok: boolean }>(`/api/entry-intents/${id}/complete`, { method: 'POST' }),

  dismissEntryIntent: (id: string) =>
    request<{ ok: boolean }>(`/api/entry-intents/${id}`, { method: 'DELETE' }),

  /**
   * Preview a group invite without auth.
   * GET /api/chat/invites/:token
   */
  getInvitePreview: (token: string) =>
    request<{
      conversationId: string;
      conversationTitle: string | null;
      memberCount: number;
      expiresAt: string;
    }>(`/api/chat/invites/${token}`, { auth: false }),

  /**
   * Check invite status with auth.
   * GET /api/chat/invites/:token/status
   */
  getInvitePreviewStatus: (token: string) =>
    request<{
      status: 'member' | 'joinable' | 'unavailable';
      conversationId?: string;
      reason?: string;
      preview?: {
        conversationId: string;
        conversationTitle: string | null;
        memberCount: number;
        expiresAt: string;
      };
    }>(`/api/chat/invites/${token}/status`),

  /**
   * Public stranger-safe profile fetch.
   * GET /api/chat/public-users/:userId
   */
  getPublicUser: (userId: string) =>
    request<{
      id: string;
      name: string;
      avatarUrl: string | null;
      isBot: boolean;
    }>(`/api/chat/public-users/${userId}`, { auth: false }),

  // ── AddMe card (OpenChat-whxy.2) ─────────────────────────────────────────
  /** The caller's own card (token + opt-in settings + stranger preview). */
  getMyCard: () => request<MyAddMeCard>('/api/card/me'),

  updateMyCard: (patch: Partial<AddMeCardSettings>) =>
    request<MyAddMeCard>('/api/card/me', { method: 'PATCH', body: JSON.stringify(patch) }),

  /** Revoke the current card link/QR and mint a new one. */
  rotateMyCard: () => request<MyAddMeCard>('/api/card/me/rotate', { method: 'POST' }),

  /**
   * Exactly what a stranger sees for a card token. Sent without auth so the
   * owner's "preview as stranger" is the real public response.
   */
  getPublicCard: (token: string) =>
    request<StrangerCard>(`/api/card/${encodeURIComponent(token)}`, { auth: false }),

  /** Add a card's owner as a contact (opens or reuses the direct chat). */
  addFromCard: (token: string) =>
    request<{ conversationId: string; created: boolean }>(
      `/api/card/${encodeURIComponent(token)}/add`,
      { method: 'POST' }
    ),

  getCardFriendStatus: (token: string) =>
    request<FriendStatus>(`/api/card/${encodeURIComponent(token)}/friend-status`),
  requestCardFriend: (token: string) =>
    request<FriendStatus>(`/api/card/${encodeURIComponent(token)}/friend-request`, { method: 'POST' }),
  getContactProfile: (userId: string, exactEmail?: string) => request<User>(`/api/private-names/${encodeURIComponent(userId)}/profile`, discoveryProofHeaders(exactEmail)),
  getPrivateName: (userId: string, exactEmail?: string) => request<{ name: string | null }>(`/api/private-names/${encodeURIComponent(userId)}`, discoveryProofHeaders(exactEmail)),
  setPrivateName: (userId: string, name: string, exactEmail?: string) => request<{ name: string }>(`/api/private-names/${encodeURIComponent(userId)}`, { ...discoveryProofHeaders(exactEmail), method: 'PUT', body: JSON.stringify({ name }) }),
  clearPrivateName: (userId: string) => request<{ name: null }>(`/api/private-names/${encodeURIComponent(userId)}`, { method: 'DELETE' }),

  listFriends: () => request<FriendLists>('/api/friends'),
  getFriendStatus: (userId: string) =>
    request<FriendStatus>(`/api/friends/users/${encodeURIComponent(userId)}`),
  changeFriend: (userId: string, action: 'request' | 'accept' | 'decline' | 'cancel' | 'remove') =>
    request<FriendStatus>(`/api/friends/users/${encodeURIComponent(userId)}/${action}`, { method: 'POST' }),

  sendContextualAgentMessage: (question: string, context: AgentPageContext) =>
    request<{ conversationId: string }>('/api/assistant/context-message', { method: 'POST', body: JSON.stringify({ question, context }) }),
  createProfileNoteReview: (subject: PrivateSubject, text: string, requestId: string) =>
    request<ProfileNoteReview>(`${privateSubjectPath(subject)}/note-reviews`, { method: 'POST', body: JSON.stringify({ text, requestId }) }),
  createPrivateAskReview: (subject: PrivateSubject, text: string, requestId: string) =>
    request<ProfileNoteReview>(`${privateSubjectPath(subject)}/note-reviews`, { method: 'POST', body: JSON.stringify({ text, requestId, asStandingAsk: true }) }),
  suggestProfileNoteReview: (id: string) =>
    request<ProfileNoteReview>(`/api/private/note-reviews/${encodeURIComponent(id)}/suggest`, { method: 'POST', body: '{}' }),
  getProfileNoteReviews: (subject: PrivateSubject) =>
    request<{ reviews: ProfileNoteReview[]; asks: PrivateAsk[] }>(`${privateSubjectPath(subject)}/note-reviews`),
  applyProfileNoteReview: (id: string, suggestionIds: string[], edits?: ProfileNoteEdit[]) =>
    request<ProfileNoteReview>(`/api/private/note-reviews/${encodeURIComponent(id)}/apply`, { method: 'POST', body: JSON.stringify({ suggestionIds, edits }) }),
  undoProfileNoteReview: (id: string) =>
    request<ProfileNoteReview>(`/api/private/note-reviews/${encodeURIComponent(id)}/undo`, { method: 'POST', body: '{}' }),
  updatePrivateAsk: (id: string, status: PrivateAsk['status']) =>
    request<{ ask: OverlayAsk }>(`/api/private/asks/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  // Asks in the owner's people overlay: their own and the people they know (OpenChat-2fsy.1). Owner-only.
  listAsks: (filter: { direction?: 'from_me' | 'for_me' | 'from_others'; status?: string; q?: string; needsRecheck?: boolean; limit?: number } = {}) => {
    // Built by hand: React Native's URLSearchParams lacks size and array-of-pairs input.
    const query = Object.entries(filter).filter(([, value]) => value !== undefined).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&');
    return request<{ asks: OverlayAsk[]; truncated: boolean }>(`/api/private/asks${query ? `?${query}` : ''}`);
  },
  getAskPublication: (id: string) => request<{ publication: AskPublication | null; recipients: { userId: string; displayName: string }[]; publishedVersionDiffers: boolean }>(`/api/private/asks/${encodeURIComponent(id)}/publication`),
  publishAsk: (id: string, body: AskPublicationRequest) => request<{ approvalRequired?: boolean; approvalGrant?: string; preview?: AskPublicationPreview; publication?: AskPublication }>(`/api/private/asks/${encodeURIComponent(id)}/publication`, { method: 'POST', body: JSON.stringify(body) }),
  revokeAskPublication: (id: string, expectedPublicationRevision: number) => request<{ publication: AskPublication | null }>(`/api/private/asks/${encodeURIComponent(id)}/publication`, { method: 'DELETE', body: JSON.stringify({ expectedPublicationRevision }) }),
  listPublishedAsks: (publisherId: string | null, cursor?: string) => request<{ publications: PublishedAsk[]; nextCursor: string | null }>(`${publisherId ? `/api/people/${encodeURIComponent(publisherId)}/ask-publications` : '/api/ask-publications/shared-with-me'}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
  getAsk: (id: string) => request<{ ask: OverlayAsk }>(`/api/private/asks/${encodeURIComponent(id)}`),
  saveAsk: (body: { author: 'self' | { kind: 'user' | 'thing' | 'unlinked'; id: string }; text: string; horizon?: OverlayAskHorizon; recheckAfter?: string }) =>
    request<{ ask: OverlayAsk; created: boolean }>('/api/private/asks', { method: 'POST', body: JSON.stringify(body) }),
  updateAsk: (id: string, patch: { status?: OverlayAskStatus; recheckedNow?: true; text?: string; horizon?: OverlayAskHorizon; carrier?: 'self' | null }) =>
    request<{ ask: OverlayAsk }>(`/api/private/asks/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  // Private graph — notes, importance, catch-up cadence and links that only the owner sees.
  getPrivatePerson: (userId: string) => request<PrivatePersonOverlay>(`/api/private/people/${encodeURIComponent(userId)}`),
  updatePrivatePerson: (userId: string, patch: { important?: boolean; cadenceDays?: number | null; cadenceMode?: 'fixed' | 'expanding'; contactedNow?: true }) =>
    request<{ card: PrivatePersonCard }>(`/api/private/people/${encodeURIComponent(userId)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  addPrivateNote: (subject: PrivateSubject, text: string) =>
    request<PrivateNote>(`${privateSubjectPath(subject)}/notes`, { method: 'POST', body: JSON.stringify({ text }) }),
  deletePrivateNote: (noteId: string) => request<{ deleted: true }>(`/api/private/notes/${encodeURIComponent(noteId)}`, { method: 'DELETE' }),
  addPrivateLink: (subject: PrivateSubject, relation: string, to: PrivateLinkTarget) =>
    request<PrivateLink>(`${privateSubjectPath(subject)}/links`, { method: 'POST', body: JSON.stringify({ relation, to }) }),
  deletePrivateLink: (linkId: string) => request<{ deleted: true }>(`/api/private/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' }),
  listPrivateThings: (query: string, kind?: PrivateThingKind, options: { after?: string; limit?: number; summary?: boolean } = {}) =>
    request<{ things: PrivateThing[]; nextCursor: string | null; total: number }>(`/api/private/things?q=${encodeURIComponent(query)}${kind ? `&kind=${kind}` : ''}${options.after ? `&after=${encodeURIComponent(options.after)}` : ''}${options.limit !== undefined ? `&limit=${options.limit}` : ''}${options.summary ? '&summary=true' : ''}`),
  createPrivateThing: (kind: PrivateThingKind, name: string) =>
    request<PrivateThing>('/api/private/things', { method: 'POST', body: JSON.stringify({ kind, name }) }),
  getPrivateThing: (thingId: string) => request<PrivateThingDetail>(`/api/private/things/${encodeURIComponent(thingId)}`),
  // Private lists: one page of members at a time (pass nextCursor back as after), add by OpenChat user / saved person, remove by link id.
  listPrivateListMembers: (listId: string, after?: string) =>
    request<{ members: PrivateListMember[]; nextCursor: string | null }>(`/api/private/lists/${encodeURIComponent(listId)}/members${after ? `?after=${encodeURIComponent(after)}` : ''}`),
  addPrivateListMember: (listId: string, member: { kind: 'user' | 'person'; id?: string; name?: string }) =>
    request<PrivateListMember>(`/api/private/lists/${encodeURIComponent(listId)}/members`, { method: 'POST', body: JSON.stringify(member) }),
  removePrivateListMember: (listId: string, linkId: string) =>
    request<{ removed: true }>(`/api/private/lists/${encodeURIComponent(listId)}/members/${encodeURIComponent(linkId)}`, { method: 'DELETE' }),
  listCatchUp: () => request<{ due: CatchUpPerson[] }>('/api/private/due'),

  // Imported chats — read-only; nothing here sends, invites or notifies anyone.
  approveBeeperWriteConnection: (offer: BeeperWriteOffer) => request<{id:string;state:string}>('/api/beeper/write-connections', {method:'POST',body:JSON.stringify({offer}),expireAuthOnForbidden:false}),
  revokeBeeperWriteConnection: (id:string) => request<{ok:true}>(`/api/beeper/write-connections/${encodeURIComponent(id)}`,{method:'DELETE',expireAuthOnForbidden:false}),
  enqueueBeeperSend: (input:{connectionId:string;operationId:string;opaqueIntent:string}) => request<{operationId:string;transportState:string;receipt:string|null;receiptRevision:number}>(`/api/beeper/write-connections/${encodeURIComponent(input.connectionId)}/sends`,{method:'POST',body:JSON.stringify({operationId:input.operationId,opaqueIntent:input.opaqueIntent}),expireAuthOnForbidden:false}),
  getBeeperSend: (connectionId:string,operationId:string) => request<{operationId:string;transportState:string;receipt:string|null;receiptRevision:number}>(`/api/beeper/write-connections/${encodeURIComponent(connectionId)}/sends/${encodeURIComponent(operationId)}`,{expireAuthOnForbidden:false}),
  listBeeperConnections: () => request<BeeperReadConnection[]>('/api/beeper/connections', { expireAuthOnForbidden: false }),
  approveBeeperConnection: (offer: BeeperPublicOffer) => request<Pick<BeeperReadConnection, 'id' | 'state' | 'accountKey' | 'expiresAt'>>('/api/beeper/connections', { method: 'POST', body: JSON.stringify({ offer }), expireAuthOnForbidden: false }),
  revokeBeeperConnection: (id: string) => request<{ ok: true }>(`/api/beeper/connections/${encodeURIComponent(id)}`, { method: 'DELETE', expireAuthOnForbidden: false }),
  getBeeperCatalogue: (id: string, options: { search?: string; cursor?: string; chatKey?: string } = {}) => {
    const query = new URLSearchParams();
    if (options.search) query.set('search', options.search);
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.chatKey) query.set('chatKey', options.chatKey);
    return request<{ connection: Pick<BeeperReadConnection, 'id' | 'state' | 'expiresAt' | 'network' | 'protocol' | 'catalogueReportedAt' | 'catalogueEmpty'>; items: BeeperCatalogueEntry[]; nextCursor?: string | null }>(`/api/beeper/connections/${encodeURIComponent(id)}/chats${query.toString() ? `?${query}` : ''}`, { expireAuthOnForbidden: false });
  },
  requestBeeperRead: (id: string, input: { chatKey: string; clientRequestId: string; kind: BeeperReadKind }) => request<BeeperReadJob>(`/api/beeper/connections/${encodeURIComponent(id)}/reads`, { method: 'POST', body: JSON.stringify(input), expireAuthOnForbidden: false }),
  attachBeeperReadIntent: (id: string, jobId: string, frame: string) => request<{ ok: true }>(`/api/beeper/connections/${encodeURIComponent(id)}/reads/${encodeURIComponent(jobId)}/intent`, { method: 'PUT', body: JSON.stringify({ frame }), expireAuthOnForbidden: false }),
  getBeeperReadJob: (id: string, jobId: string) => request<BeeperReadJob>(`/api/beeper/connections/${encodeURIComponent(id)}/reads/${encodeURIComponent(jobId)}`, { expireAuthOnForbidden: false }),
  listImportedChats: () => request<{ chats: ImportedChatSummary[] }>('/api/imported-chats'),
  getImportedChat: (chatId: string) => request<ImportedChatSummary>(importedChatPath(chatId)),
  removeChatSave: (chatId: string, sourceMessageId: string) => request<{removed: boolean}>(`${importedChatPath(chatId)}/memory/saved/${encodeURIComponent(sourceMessageId)}`, {method: 'DELETE'}),
  dismissChatSuggestion: (chatId: string, itemId: string) => request<{dismissed: boolean}>(`${importedChatPath(chatId)}/memory/dismissed`, {method: 'POST', body: JSON.stringify({itemId})}),
  getChatMemory: (chatId: string) => request<ChatMemory>(`${importedChatPath(chatId)}/memory`),
  saveChatMessage: (chatId: string, sourceMessageId: string) => request<{saved: boolean}>(`${importedChatPath(chatId)}/memory/saved`, {method: 'POST', body: JSON.stringify({sourceMessageId})}),
  getImportedMessage: (chatId: string, sourceMessageId: string) => request<ImportedMessage>(`${importedChatPath(chatId)}/messages/${encodeURIComponent(sourceMessageId)}`),
  listImportedMessages: (chatId: string, before?: string | null, limit = 100) =>
    request<{ messages: ImportedMessage[]; nextCursor: string | null }>(`${importedChatPath(chatId)}/messages?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`),
  listImportedPeople: (chatId: string) => request<{ people: ImportedPerson[] }>(`${importedChatPath(chatId)}/people`),
  getImportedPerson: (chatId: string, participantId: string) => request<ImportedPersonProfile>(`${importedChatPath(chatId)}/people/${encodeURIComponent(participantId)}`),
  listImportedAsks: (chatId: string) => request<{ asks: ImportedAsk[] }>(`${importedChatPath(chatId)}/asks`),
  setImportedAskStatus: (chatId: string, askId: string, ownerStatus: Exclude<ImportedAskStatus, 'unknown'> | null) =>
    request<{ ask: ImportedAsk }>(`${importedChatPath(chatId)}/asks/${encodeURIComponent(askId)}`, { method: 'PATCH', body: JSON.stringify({ ownerStatus }) }),

  /**
   * Accept/join via invite token. Idempotent if already a member.
   * POST /api/chat/invites/:token/accept
   * Returns { conversationId, conversation }.
   */
  acceptInvite: (token: string) =>
    request<{ conversationId: string; conversation: Conversation }>(
      `/api/chat/invites/${token}/accept`,
      { method: 'POST' }
    ),

  /**
   * Revoke an invite. Owner-only.
   * DELETE /api/chat/conversations/:id/invites/:token
   */
  revokeInvite: (conversationId: string, token: string) =>
    request<{ ok: boolean }>(
      `/api/chat/conversations/${conversationId}/invites/${token}`,
      { method: 'DELETE' }
    ),

  // ── Message forwarding (OpenChat-hhc) ─────────────────────────────────────

  /**
   * Forward a message to another conversation. The server creates a new
   * Message in the target conversation with forwardedFrom* fields set.
   * POST /api/chat/messages/:id/forward
   */
  forwardMessage: (messageId: string, toConversationId: string) =>
    request<Message>(`/api/chat/messages/${messageId}/forward`, {
      method: 'POST',
      body: JSON.stringify({ toConversationId }),
      expireAuthOnForbidden: false,
    }),

  /**
   * Forward a message to the current user's PRIVATE Assistant DM (openchat-ug6).
   *
   * Unlike forwardMessage (which posts into a shared conversation the user
   * picks), this is private — the server drops the quoted message into the
   * caller's own Assistant conversation and, when a `question` is supplied,
   * asks the assistant about it. Nothing is posted into the shared/source
   * conversation.
   *
   * POST /api/assistant/forward
   *   body: { sourceConversationId, sourceMessageId, question? }
   *   -> { conversationId }   // the user's Assistant DM to navigate to
   *
   * Server-side endpoint is being built in parallel; we code to this contract.
   */
  forwardToAssistant: (params: {
    sourceConversationId: string;
    sourceMessageId: string;
    question?: string;
  }) =>
    request<{ conversationId: string }>('/api/assistant/forward', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  // ── Thoughts (OpenChat-zi1) ────────────────────────────────────────────────

  /**
   * List my thoughts, newest first. When `q` is provided the server matches
   * against thought text OR any tag (case-insensitive). Composable with
   * `before` pagination.
   */
  getThoughts: (opts?: { limit?: number; before?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.limit) qs.set('limit', String(opts.limit));
    if (opts?.before) qs.set('before', opts.before);
    if (opts?.q) qs.set('q', opts.q);
    const q = qs.toString();
    return request<Thought[]>(`/api/thoughts${q ? `?${q}` : ''}`);
  },

  /**
   * Search the caller's Vision notes (server-side, bounded to 2.5 s). Returns
   * the raw payload; decode with `decodeVisionSearchResponse`.
   */
  visionSearchThoughts: (params: { q: string; chip: 'openchat' | 'all'; cursor?: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ q: params.q, chip: params.chip });
    if (params.cursor) qs.set('cursor', params.cursor);
    return request<unknown>(`/api/thoughts/vision-search?${qs.toString()}`, { signal, expireAuthOnForbidden: false });
  },

  /**
   * Create a new thought. `sourceMessageId` records save-to-thoughts
   * provenance from a chat message; `pinToConversationId` additionally pins
   * the new thought to that conversation ("Save & pin").
   * `scopeConversationId` associates a private entry with a chat without sharing.
   */
  createThought: (body: {
    text: string;
    kind?: ThoughtKind;
    status?: ThoughtStatus;
    sourceMessageId?: string;
    pinToConversationId?: string;
    scopeConversationId?: string;
  }) =>
    request<Thought>('/api/thoughts', {
      method: 'POST',
      body: JSON.stringify(body),
      expireAuthOnForbidden: false,
    }),

  /** Chat-scoped thoughts, including the caller's private scoped entries. */
  getConversationThoughts: (conversationId: string, opts?: { q?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set('q', opts.q);
    const q = qs.toString();
    return request<ConversationThoughts>(
      `/api/thoughts/conversation/${encodeURIComponent(conversationId)}${q ? `?${q}` : ''}`
    );
  },

  /** Ranked tags for chat or Stream; empty conversationId uses current chats. */
  getHashtagSuggestions: (conversationId: string, q = '', limit = 8) => {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (conversationId) params.set('conversationId', conversationId);
    return request<HashtagSuggestion[]>(`/api/thoughts/tags/suggestions?${params}`);
  },

  getMessageContext: (id: string) => request<{
    conversation: { id: string; name?: string; type: string };
    messageId: string;
    messages: { id: string; content: string; createdAt: string; senderName?: string; messageType?: string }[];
  }>(`/api/chat/message-context?${new URLSearchParams({ messageId: id })}`),

  getThoughtContext: (id: string) => request<{
    conversation: { id: string; name?: string; type: string };
    messageId: string;
    messages: { id: string; content: string; createdAt: string; senderName?: string }[];
  }>(`/api/thoughts/${encodeURIComponent(id)}/context`),

  /** Collapse or expand any Stream entry I can read, for me only. */
  setThoughtCollapsed: (id: string, collapsed: boolean) =>
    request<{ id: string; collapsed: boolean }>(`/api/thoughts/${encodeURIComponent(id)}/collapsed`, {
      method: 'PUT',
      body: JSON.stringify({ collapsed }),
    }),

  /** Pin one of my thoughts to a conversation I participate in. */
  pinThought: (id: string, conversationId: string, expectedText: string) =>
    request<Thought>(`/api/thoughts/${encodeURIComponent(id)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ conversationId, ...(expectedText !== undefined ? { expectedText } : {}) }),
      expireAuthOnForbidden: false,
    }),

  /** Unpin a thought from a conversation (owner or pinner only). */
  unpinThought: async (id: string, conversationId: string): Promise<void> => {
    const token = await getToken();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers['authorization'] = `Bearer ${token}`;
    const res = await authenticatedFetch(
      `${OPENCHAT_URL}/api/thoughts/${encodeURIComponent(id)}/pin/${encodeURIComponent(conversationId)}`,
      { method: 'DELETE', headers }
    );
    if (!res.ok) {
      const text = await res.text();
      throw new ApiError(res.status, `${res.status}: ${text}`, text);
    }
  },

  /** Update an existing thought. */
  updateThought: (
    id: string,
    fields: { text?: string; kind?: ThoughtKind; status?: ThoughtStatus }
  ) =>
    request<Thought>(`/api/thoughts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(fields),
      expireAuthOnForbidden: false,
    }),

  /** Delete a thought (204 response → returns void). */
  deleteThought: async (id: string): Promise<void> => {
    const token = await getToken();
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers['authorization'] = `Bearer ${token}`;
    const res = await authenticatedFetch(`${OPENCHAT_URL}/api/thoughts/${id}`, {
      method: 'DELETE',
      headers,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new ApiError(res.status, `${res.status}: ${text}`, text);
    }
  },

  // ── Agent API keys (OpenChat-7c9) ────────────────────────────────────────

  /** List the caller's agent keys (no plaintext). */
  listAgentKeys: () => request<AgentKey[]>('/api/agent-keys'),

  /**
   * Create a new agent key. Returns the full plaintext key once.
   * (Re-viewable via revealAgentKey after creation.)
   */
  createAgentKey: (params: {
    name: string;
    scopes?: string[];
    agentName?: string;
    expiresAt?: string;
  }) =>
    request<AgentKeyCreateResult>('/api/agent-keys', {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  /** Reveal the full plaintext key (writes audit log). */
  revealAgentKey: (id: string) =>
    request<{ id: string; name: string; key: string }>(`/api/agent-keys/${id}/reveal`),

  /** Change what an agent key may send as (premium policies need the entitlement). */
  setAgentKeySendAs: (id: string, sendAsPolicy: SendAsPolicy) =>
    request<AgentKey>(`/api/agent-keys/${id}`, { method: 'PATCH', body: JSON.stringify({ sendAsPolicy }) }),

  /** Entitlement and the send-as policy for connected apps (Ideaflow connector). */
  getSendAsSettings: () =>
    request<{ entitled: boolean; connectedAppPolicy: SendAsPolicy }>('/api/agent-keys/send-as'),
  setConnectedAppSendAs: (connectedAppPolicy: SendAsPolicy) =>
    request<{ entitled: boolean; connectedAppPolicy: SendAsPolicy }>('/api/agent-keys/send-as', {
      method: 'PUT', body: JSON.stringify({ connectedAppPolicy }),
    }),

  /** Owner-only: what your agents sent, newest first. */
  listAgentActivity: (limit = 50) =>
    request<{ activity: AgentActivity[] }>(`/api/agent-keys/activity?limit=${limit}`),

  /** Revoke an agent key immediately. */
  revokeAgentKey: (id: string) =>
    request<{ ok: boolean }>(`/api/agent-keys/${id}`, { method: 'DELETE' }),

  // ── Data export (OpenChat export UX) ─────────────────────────────────────

  exportConversation: (conversationId: string, range: ExportRangeKey) =>
    requestJsonDownload(
      `/api/chat/conversations/${conversationId}/export?range=${encodeURIComponent(range)}`,
      `openchat-conversation-${range}.json`
    ),

  exportAccount: (range: ExportRangeKey) =>
    requestJsonDownload(
      `/api/auth/export?range=${encodeURIComponent(range)}`,
      `openchat-account-${range}.json`
    ),
};
