import { randomBytes } from 'node:crypto';

export const DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 10_000;
export const DELIVERY_MESSAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const DELIVERY_RECEIPT = /^[0-9a-f]{32}$/;

type Observation = 'native_foreground' | 'native_tap';
type DeliveryEntry = {
  receipt: string;
  expiresAt: number;
  nativeEnqueuedAt?: string;
  webEnqueuedAt?: string;
  client?: { reportedAt: string; observation: Observation };
};

// The process keeps only one bounded, short-lived summary per recipient/message.
// A restart, a different replica, or eviction can all remove evidence.
const entries = new Map<string, DeliveryEntry>();
const keyFor = (userId: string, messageId: string) => JSON.stringify([userId, messageId]);

// Entries are inserted in expiry order. Sweep unread entries without keeping
// Node alive or scanning the active part of the store.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of entries) {
    if (entry.expiresAt > now) break;
    entries.delete(key);
  }
}, 60_000).unref();

function findEntry(key: string) {
  const entry = entries.get(key);
  if (entry && entry.expiresAt <= Date.now()) {
    entries.delete(key);
    return undefined;
  }
  return entry;
}

export function beginPushDiagnostics(userId: string, messageId: string) {
  const key = keyFor(userId, messageId);
  const existing = findEntry(key);
  if (existing) return existing.receipt;

  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  const receipt = randomBytes(16).toString('hex');
  entries.set(key, { receipt, expiresAt: Date.now() + DELIVERY_WINDOW_MS });
  return receipt;
}

export function recordProviderEnqueue(
  userId: string, messageId: string, receipt: string, transport: 'native' | 'web',
) {
  const entry = findEntry(keyFor(userId, messageId));
  if (entry?.receipt !== receipt) return;
  const now = new Date().toISOString();
  if (transport === 'native') entry.nativeEnqueuedAt ??= now;
  else entry.webEnqueuedAt ??= now;
}

export function matchesDeliveryReceipt(userId: string, messageId: string, receipt: string) {
  return findEntry(keyFor(userId, messageId))?.receipt === receipt;
}

export function recordClientDelivery(
  userId: string, messageId: string, receipt: string, observation: Observation,
) {
  const entry = findEntry(keyFor(userId, messageId));
  if (entry?.receipt !== receipt) return false;
  entry.client ??= { reportedAt: new Date().toISOString(), observation };
  return true;
}

function enqueueProjection(enqueuedAt?: string) {
  return enqueuedAt ? { status: 'provider_accepted', enqueuedAt } : { status: 'unknown' };
}

export function getDeliveryDiagnostics(userId: string, messageId: string) {
  const entry = findEntry(keyFor(userId, messageId));
  return {
    pushEnqueue: {
      native: enqueueProjection(entry?.nativeEnqueuedAt),
      web: enqueueProjection(entry?.webEnqueuedAt),
    },
    clientDelivery: entry?.client ? { status: 'reported', ...entry.client } : { status: 'unknown' },
  };
}
