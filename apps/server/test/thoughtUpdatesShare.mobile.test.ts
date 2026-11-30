import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  params: {} as Record<string, unknown>,
  goBack: vi.fn(), create: vi.fn(), update: vi.fn(), share: vi.fn(), alert: vi.fn(),
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', Alert: { alert: mocks.alert }, KeyboardAvoidingView: 'KeyboardAvoidingView',
  Platform: { OS: 'ios', select: (v: any) => v.ios ?? v.default }, ScrollView: 'ScrollView',
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 }, Text: 'Text', TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity', View: 'View',
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ goBack: mocks.goBack }), useRoute: () => ({ params: mocks.params }) }));
vi.mock('../../mobile/src/contexts/ThemeContext', () => ({ useTheme: () => ({ scheme: 'light' }) }));
vi.mock('../../mobile/src/services/thoughts', () => ({ createThought: mocks.create, updateThought: mocks.update }));
vi.mock('../../mobile/src/api/client', () => ({ api: { shareThoughtToUpdates: mocks.share } }));
import { AddEditThoughtScreen as Screen } from '../../mobile/src/screens/AddEditThoughtScreen.js';
let root: ReturnType<typeof create> | undefined;
const press = (label: string) => root!.root.findAllByType('TouchableOpacity')
  .find(n => n.findAllByType('Text').some(t => t.props.children === label))!.props.onPress();

beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.params = {};
  mocks.create.mockResolvedValue({ id: 'new-thought' });
  mocks.update.mockResolvedValue({});
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; vi.useRealTimers(); delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT; });

it('a failed share after create retries without creating a duplicate entry', async () => {
  mocks.share.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
  await act(async () => { root = create(React.createElement(Screen)); });
  await act(async () => root!.root.findByType('TextInput').props.onChangeText('Shipped the launch'));
  await act(async () => press('Public updates'));
  await act(async () => press('Add to Stream'));
  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.goBack).not.toHaveBeenCalled();
  await act(async () => press('Add to Stream'));
  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.update).toHaveBeenCalledWith('new-thought', expect.objectContaining({ text: 'Shipped the launch' }));
  expect(mocks.share).toHaveBeenLastCalledWith('new-thought', 'public');
  expect(mocks.goBack).toHaveBeenCalled();
});

it('an entry whose share state is unknown is not changed unless you choose', async () => {
  mocks.params = { thought: { id: 't1', text: 'Note', kind: 'observation', status: 'none' } };
  await act(async () => { root = create(React.createElement(Screen)); });
  await act(async () => press('Save changes'));
  expect(mocks.share).not.toHaveBeenCalled();
  await act(async () => press('Not shared'));
  await act(async () => press('Save changes'));
  expect(mocks.share).toHaveBeenCalledWith('t1', null);
});

it('unsharing a known public entry removes it from the feed', async () => {
  mocks.params = { thought: { id: 't2', text: 'Launch', kind: 'observation', status: 'none', feed: 'public' } };
  await act(async () => { root = create(React.createElement(Screen)); });
  await act(async () => press('Not shared'));
  await act(async () => press('Save changes'));
  expect(mocks.share).toHaveBeenCalledWith('t2', null);
});
