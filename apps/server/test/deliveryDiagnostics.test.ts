import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginPushDiagnostics, DELIVERY_WINDOW_MS, getDeliveryDiagnostics,
  recordClientDelivery, recordProviderEnqueue,
} from '../src/services/deliveryDiagnostics.js';

describe('bounded delivery metadata', () => {
  afterEach(() => vi.useRealTimers());

  it('expires the push stages and rejects a late or stale report', () => {
    vi.useFakeTimers();
    const user = 'expiry-account';
    const message = 'expiry-message';
    const receipt = beginPushDiagnostics(user, message);
    recordProviderEnqueue(user, message, receipt, 'native');
    expect(recordClientDelivery(user, message, receipt, 'native_tap')).toBe(true);
    vi.advanceTimersByTime(DELIVERY_WINDOW_MS);
    expect(getDeliveryDiagnostics(user, message)).toEqual({
      pushEnqueue: { native: { status: 'unknown' }, web: { status: 'unknown' } },
      clientDelivery: { status: 'unknown' },
    });
    const newReceipt = beginPushDiagnostics(user, message);
    expect(newReceipt).not.toBe(receipt);
    expect(recordClientDelivery(user, message, receipt, 'native_tap')).toBe(false);
    recordProviderEnqueue(user, message, receipt, 'native');
    expect(getDeliveryDiagnostics(user, message).pushEnqueue.native).toEqual({ status: 'unknown' });
  });

  it('evicts the oldest entry at capacity and keeps the newest evidence', () => {
    const user = 'capacity-account';
    const oldest = beginPushDiagnostics(user, 'oldest');
    recordProviderEnqueue(user, 'oldest', oldest, 'web');
    for (let i = 0; i < 9_999; i++) beginPushDiagnostics(user, `intermediate-${i}`);
    expect(getDeliveryDiagnostics(user, 'oldest').pushEnqueue.web.status).toBe('provider_accepted');

    const newest = beginPushDiagnostics(user, 'newest');
    recordProviderEnqueue(user, 'newest', newest, 'web');
    expect(getDeliveryDiagnostics(user, 'oldest').pushEnqueue.web.status).toBe('unknown');
    expect(recordClientDelivery(user, 'oldest', oldest, 'native_foreground')).toBe(false);
    expect(getDeliveryDiagnostics(user, 'newest').pushEnqueue.web.status).toBe('provider_accepted');
  });
});
