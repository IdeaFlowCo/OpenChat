import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginPushDiagnostics, DELIVERY_WINDOW_MS, getDeliveryDiagnostics,
  recordClientDelivery, recordProviderEnqueue,
} from '../src/services/deliveryDiagnostics.js';

describe('bounded delivery metadata', () => {
  afterEach(() => vi.useRealTimers());

  it('expires the push stages and rejects a late or stale report', () => {
    vi.useFakeTimers();
    const subject = { userId: 'expiry-account', conversationId: 'chat', messageId: 'expiry-message' };
    const receipt = beginPushDiagnostics(subject);
    recordProviderEnqueue(subject, receipt, 'native');
    expect(recordClientDelivery(subject, receipt, 'native_tap')).toBe(true);
    vi.advanceTimersByTime(DELIVERY_WINDOW_MS);
    expect(getDeliveryDiagnostics(subject)).toEqual({
      pushEnqueue: { native: { status: 'unknown' }, web: { status: 'unknown' } },
      clientDelivery: { status: 'unknown' },
    });
    const newReceipt = beginPushDiagnostics(subject);
    expect(newReceipt).not.toBe(receipt);
    expect(recordClientDelivery(subject, receipt, 'native_tap')).toBe(false);
    recordProviderEnqueue(subject, receipt, 'native');
    expect(getDeliveryDiagnostics(subject).pushEnqueue.native).toEqual({ status: 'unknown' });
  });

  it('keeps a message id scoped to its conversation', () => {
    const subject = { userId: 'member', conversationId: 'original-chat', messageId: 'reused-message' };
    const receipt = beginPushDiagnostics(subject);
    recordProviderEnqueue(subject, receipt, 'native');
    const differentChat = { ...subject, conversationId: 'different-chat' };
    expect(recordClientDelivery(differentChat, receipt, 'native_tap')).toBe(false);
    expect(getDeliveryDiagnostics(differentChat).pushEnqueue.native.status).toBe('unknown');
  });

  it('evicts the oldest entry at capacity and keeps the newest evidence', () => {
    const subject = (messageId: string) => ({ userId: 'capacity-account', conversationId: 'chat', messageId });
    const oldest = beginPushDiagnostics(subject('oldest'));
    recordProviderEnqueue(subject('oldest'), oldest, 'web');
    for (let i = 0; i < 9_999; i++) beginPushDiagnostics(subject(`intermediate-${i}`));
    expect(getDeliveryDiagnostics(subject('oldest')).pushEnqueue.web.status).toBe('provider_accepted');

    const newest = beginPushDiagnostics(subject('newest'));
    recordProviderEnqueue(subject('newest'), newest, 'web');
    expect(getDeliveryDiagnostics(subject('oldest')).pushEnqueue.web.status).toBe('unknown');
    expect(recordClientDelivery(subject('oldest'), oldest, 'native_foreground')).toBe(false);
    expect(getDeliveryDiagnostics(subject('newest')).pushEnqueue.web.status).toBe('provider_accepted');
  });
});
