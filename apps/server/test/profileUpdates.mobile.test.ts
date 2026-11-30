import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUpdates: vi.fn(), listReaders: vi.fn(), invite: vi.fn(), revoke: vi.fn(), copy: vi.fn(),
}));
vi.mock('react-native', () => ({ Text: 'Text', View: 'View', TouchableOpacity: 'TouchableOpacity', StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 }, Platform: { OS: 'ios', select: (v: any) => v.ios ?? v.default } }));
vi.mock('@react-navigation/native', async () => {
  const react = await import('react');
  return { useFocusEffect: (effect: () => void | (() => void)) => react.useEffect(effect, [effect]) };
});
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copy }));
vi.mock('../../mobile/src/contexts/ThemeContext', () => ({ useTheme: () => ({ scheme: 'light' }) }));
vi.mock('../../mobile/src/components/ui', () => ({
  Card: ({ children }: any) => React.createElement('Card', {}, children),
  SectionLabel: ({ children }: any) => React.createElement('Text', {}, children),
  Button: ({ label, onPress, disabled }: any) => React.createElement('TouchableOpacity', { onPress, disabled }, React.createElement('Text', {}, label)),
}));
vi.mock('../../mobile/src/api/client', () => ({ api: {
  getUpdates: mocks.getUpdates, listUpdateReaders: mocks.listReaders,
  inviteUpdateReader: mocks.invite, revokeUpdateReader: mocks.revoke,
} }));
import { ProfileUpdates } from '../../mobile/src/components/ProfileUpdates.js';

let root: ReturnType<typeof create> | undefined;
const texts = () => root!.root.findAllByType('Text').map(n => [n.props.children].flat(Infinity).filter(c => typeof c === 'string').join(''));
const button = (label: string) => root!.root.findAllByType('TouchableOpacity').find(n => n.findAllByType('Text').some(t => t.props.children === label));

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.getUpdates.mockResolvedValue({
    author: { id: 'rowan', name: 'Rowan' },
    updates: [{ id: 't1', text: 'Shipped the v2 launch', tags: ['professional'], feed: 'public', sharedAt: '2026-11-29T00:00:00Z' }],
    publicFeedUrl: 'https://chat.example.test/api/feeds/rowan.xml',
  });
  mocks.listReaders.mockResolvedValue({ readers: [], publicFeedUrl: 'x' });
  mocks.invite.mockResolvedValue({ readerId: 'rowan', privateFeedUrl: 'https://chat.example.test/api/feeds/me/private.xml?reader=rowan&key=abc' });
  mocks.revoke.mockResolvedValue(undefined);
  mocks.copy.mockResolvedValue(true);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT; });

it('shows what the person shared, with topics and their public feed link', async () => {
  await act(async () => { root = create(React.createElement(ProfileUpdates, { userId: 'rowan', name: 'Rowan', isSelf: false })); });
  expect(mocks.getUpdates).toHaveBeenCalledWith('rowan');
  expect(texts()).toContain('Shipped the v2 launch');
  expect(texts()).toContain('Public · #professional');
  await act(async () => button('Copy public feed link (RSS)')!.props.onPress());
  expect(mocks.copy).toHaveBeenCalledWith('https://chat.example.test/api/feeds/rowan.xml');
});

it('invites explicitly, shows the private link once, then revokes', async () => {
  await act(async () => { root = create(React.createElement(ProfileUpdates, { userId: 'rowan', name: 'Rowan', isSelf: false })); });
  expect(mocks.invite).not.toHaveBeenCalled();
  await act(async () => button('Let Rowan read your private updates')!.props.onPress());
  expect(mocks.invite).toHaveBeenCalledWith('rowan');
  expect(texts()).toContain('https://chat.example.test/api/feeds/me/private.xml?reader=rowan&key=abc');
  await act(async () => button('Stop Rowan reading your private updates')!.props.onPress());
  expect(mocks.revoke).toHaveBeenCalledWith('rowan');
  expect(texts().join('\n')).not.toContain('key=abc');
  expect(texts()).toContain('Rowan can no longer read your private updates');
});

it('on your own profile offers no reader controls', async () => {
  await act(async () => { root = create(React.createElement(ProfileUpdates, { userId: 'me', name: 'Me', isSelf: true })); });
  expect(mocks.listReaders).not.toHaveBeenCalled();
  expect(button('Let Me read your private updates')).toBeUndefined();
});
