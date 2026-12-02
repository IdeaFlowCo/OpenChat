import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ navigate: vi.fn(), collapsed: true, setCollapsed: vi.fn(), feed: [] as any[], embed: false, storage: new Map<string,string>() }));
vi.mock('react-native', () => ({
  View: 'View', Text: 'Text', TouchableOpacity: 'TouchableOpacity', ScrollView: 'ScrollView', ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (x: any) => x, hairlineWidth: 1 }, Platform: { OS: 'web', select: (x: any) => x.web ?? x.default },
}));
vi.mock('@react-navigation/native', () => ({ useNavigation: () => ({ navigate: mocks.navigate }), useFocusEffect: (effect: any) => React.useEffect(effect, [effect]) }));
vi.mock('../../mobile/src/contexts/ThemeContext', () => ({ useTheme: () => ({ scheme: 'light' }) }));
vi.mock('../../mobile/src/contexts/ChatContext', () => ({ useChat: () => ({ isAuthed: false }) }));
vi.mock('../../mobile/src/api/client', () => ({ api: { listStoryFeed: async () => mocks.feed } }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async (key: string) => mocks.storage.get(key) ?? null } }));
vi.mock('../../mobile/src/services/unlinkedEmbed', () => ({ isUnlinkedEmbed: () => mocks.embed }));
vi.mock('../../mobile/src/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('../../mobile/src/components/Avatar', () => ({ Avatar: () => null }));
vi.mock('../../mobile/src/components/ConnectAgentLink', () => ({ ConnectAgentLink: () => React.createElement('Tool', { name: 'Connect an agent' }) }));
vi.mock('../../mobile/src/components/MachineAgentLink', () => ({ MachineAgentLink: () => React.createElement('Tool', { name: 'Machine agent' }) }));
vi.mock('../../mobile/src/components/ContextReviewLink', () => ({ ContextReviewLink: () => React.createElement('Tool', { name: 'Agent drafts' }) }));
vi.mock('../../mobile/src/components/BeeperChatsLink', () => ({ BeeperChatsLink: () => React.createElement('Tool', { name: 'Beeper chats' }) }));
vi.mock('../../mobile/src/components/ImportedChatsLink', () => ({ ImportedChatsLink: () => React.createElement('Tool', { name: 'Imported chats' }) }));
vi.mock('../../mobile/src/contexts/SocialExperienceContext', async (original) => ({ ...await original<any>(), useSocialExperience: () => ({ enhanced: true, storiesCollapsed: mocks.collapsed, setStoriesCollapsed: mocks.setCollapsed }) }));
import { ConversationShortcuts } from '../../mobile/src/components/ConversationShortcuts';
import { StoriesStrip } from '../../mobile/src/components/StoriesStrip';

beforeEach(() => { mocks.navigate.mockReset(); mocks.setCollapsed.mockReset(); mocks.feed=[]; mocks.collapsed=true; mocks.embed=false; mocks.storage.clear(); });
const render = async (element: React.ReactElement) => { let root!: ReactTestRenderer; await act(async () => { root=create(element); }); return root; };
const buttons = (root: ReactTestRenderer) => root.root.findAllByType('TouchableOpacity');

describe('compact Chats chrome', () => {
  it('keeps People/requests and Communities one tap away; tools mount only after More and can be collapsed', async () => {
    const root=await render(React.createElement(ConversationShortcuts,{friendRequestCount:2}));
    expect(root.root.findAllByType('Tool')).toHaveLength(0);
    await act(async () => { buttons(root)[0].props.onPress(); buttons(root)[1].props.onPress(); });
    expect(mocks.navigate.mock.calls).toEqual([['Friends',{ section:'requests' }],['Communities']]);
    expect(buttons(root)[0].props.accessibilityLabel).toBe('People, 2 friend requests');
    await act(async () => { buttons(root)[2].props.onPress(); });
    expect(root.root.findAllByType('Tool').map(x=>x.props.name)).toEqual(['Connect an agent','Machine agent','Agent drafts','Beeper chats','Imported chats']);
    expect(buttons(root)[2].props.accessibilityState.expanded).toBe(true);
    await act(async () => { buttons(root)[2].props.onPress(); });
    expect(root.root.findAllByType('Tool')).toHaveLength(0);
    await act(async()=>root.unmount());
  });
  it('does not leak host navigation into the Unlinked embed', async () => {
    mocks.embed=true; const root=await render(React.createElement(ConversationShortcuts)); expect(root.toJSON()).toBeNull(); await act(async()=>root.unmount());
  });
  it('empty Stories has no tall rail while Share and Review still work', async () => {
    mocks.collapsed=false; const share=vi.fn(), review=vi.fn();
    const root=await render(React.createElement(StoriesStrip,{onCreate:share,onOpenStory:vi.fn(),onOpenReview:review}));
    expect(root.root.findAllByType('ScrollView')).toHaveLength(0);
    await act(async()=>{ buttons(root).find(x=>x.props.accessibilityLabel==='Share a new Story')!.props.onPress(); buttons(root).find(x=>x.props.accessibilityLabel==='Open agent Review')!.props.onPress(); });
    expect(share).toHaveBeenCalledOnce(); expect(review).toHaveBeenCalledOnce(); await act(async()=>root.unmount());
  });
  it('Stories remain discoverable and explicitly expanded stories can be opened', async () => {
    mocks.feed=[{ id:'story', author:{name:'Ada'}, storyExpiresAt:new Date(Date.now()+3600000).toISOString() }]; const open=vi.fn();
    const element=React.createElement(StoriesStrip,{onCreate:vi.fn(),onOpenStory:open,onOpenReview:vi.fn()});
    const root=await render(element); expect(root.root.findAllByType('ScrollView')).toHaveLength(0);
    await act(async()=>buttons(root).find(x=>x.props.accessibilityLabel==='Show Stories')!.props.onPress());
    expect(mocks.setCollapsed).toHaveBeenCalledWith(false);
    mocks.collapsed=false; await act(async()=>root.update(React.cloneElement(element)));
    expect(root.root.findAllByType('ScrollView')).toHaveLength(1);
    await act(async()=>buttons(root).find(x=>x.props.accessibilityLabel?.startsWith("Ada's Story"))!.props.onPress());
    expect(open).toHaveBeenCalledWith(mocks.feed[0]); await act(async()=>root.unmount());
  });
  it('defaults to collapsed on a fresh device but respects an explicitly expanded preference', async () => {
    const real=await vi.importActual<any>('../../mobile/src/contexts/SocialExperienceContext');
    const states:boolean[]=[]; const Probe=()=>{ states.push(real.useSocialExperience().storiesCollapsed);return null; };
    let root=await render(React.createElement(real.SocialExperienceProvider,null,React.createElement(Probe)));
    expect(states.every(x=>x===true)).toBe(true); await act(async()=>root.unmount());
    mocks.storage.set('openchat.stories-collapsed','false');states.length=0;
    root=await render(React.createElement(real.SocialExperienceProvider,null,React.createElement(Probe)));
    expect(states.at(-1)).toBe(false);await act(async()=>root.unmount());
  });
});
