# OpenChat Client Surface Map

Every screen in `apps/mobile` (the canonical served client), its organizing noun, its front doors from cold open, and its one canonical visible label.

> **Rule for new screens:** Every new screen or feature adds a row to this map in the same PR.
>
> **The Front-Door Test:** From the Chats screen, every feature must be reachable in at most two taps. Every tap must have a visible word (not only an accessibility label / icon glyph), and the word must be the one a user would search for.

---

## Surface Map

| Screen | Noun | Canonical Visible Label | Front Doors from Chats | Taps from Chats | Notes |
|---|---|---|---|:---:|---|
| *(sheet)* Message translation | Chats | **Translate** / **Auto-translate** | Chats › conversation › Translate | 2 | Per-chat automatic/offer/manual modes and target language; message **More** or long-press › **Translate to …**; **Show original** on translations. Global defaults in Settings. [Behavior](message-translation.md). |
| `Login` | Account | **Sign in with Ideaflow** on web, iOS and Android (the only control, plus **Sign in with Apple** on iOS until Ideaflow ID offers Apple; legacy methods only when the server disables Ideaflow) | Cold open while signed out | — | Web leaves for id.ideaflow.app on mount when the Ideaflow ID button would be the only control (no one-button page; the page with the button remains as the retry after a start failure or OIDC error); the first sign-in after an explicit sign-out asks which account; see [Ideaflow web sign-in surface](./ideaflow-id-migration.md#web-sign-in-surface-you-sign-in-with-ideaflow) and [native sign-in](./ideaflow-id-migration.md#native-sign-in-ios-and-android-code-xbh14). Pre-login release label and Google sign-in feedback; see [sign-in and release reporting](../apps/mobile/README.md#google-sign-in-and-release-reporting). |
| `PasswordRecoveryHelp` | Account | **Forgot password?** | Signed-out Login › Forgot password? | — | See [password recovery help](../apps/mobile/README.md#password-recovery-entry). |
| `MyCard` | Me | **Profile** (shareable section: **My card**) | 1. Phone: tapping own avatar (Chats header left)<br>2. Desktop: sidebar avatar › account menu › **Profile**<br>3. Settings › Contacts › My card | 1 (phone) / 2 (desktop) | Profile first (OpenChat-eo3n.7): photo, name, headline and links, then **Share profile** (a sheet with the card QR, **Copy** link, **Share link**, **Open in WhatsApp** and **Reset card link**) and **Edit profile**. **What people see** gives each field an audience the server honours today: Name *Everyone*; Photo *Everyone* / *Not on card*; Headline, LinkedIn, X and Website *Friends & card* / *Only me* (the card's `show*` flags; friends see them on Contact info). **Preview your card**, profile settings, and **Account › Sign out**. The identity header and the Profile/Settings/Sign out menu render even if the card request fails. |
| `ProfileEdit` | Me | **Edit profile** | 1. Profile › Header row (tap photo/name)<br>2. Profile › "Edit profile" row<br>3. Settings › Account › Edit profile<br>4. Self-DM chat header tap | 2 | Profile photo, display name, headline, status message, and directory visibility. |
| `Conversations` | Chats | **Chats** | Bottom tab "Chats"; desktop sidebar | 0 | Home screen. Pinned OpenChat Agent row sits at top of conversation list. One **People** row sits above chats, with a **Requests n** count only when there are requests (it then opens Requests). Rows show the time today, Yesterday, a weekday within a week, then a short date; presence dots only when someone is online. Stories: a slim rail with Hide/Show and no explainer (OpenChat-eo3n.8). |
| `Chat` | Chats | **Chat** (Header: participant / group / bot name) | 1. Tapping any conversation row in Chats<br>2. Profile › OpenChat Agent row<br>3. New Chat recipient selection | 1 | Message thread, composer, voice memo, media attachments (up to 10 photos per message from the library, the composer **camera** button on iOS/Android, or paste / drag-and-drop on web; shown as a grid with a swipeable, pinch-zoom, landscape-capable viewer: **Rotate**, **Save** / **Save all N** (straight to Photos; **Download** on web), **Share**, a thumbnail strip, and for unsent photos **Rotate** (applied before sending) and **Remove**; long-press a photo message › **Save photo** / **Save all N photos**), and conversation options. |
| `Chat` message links | Chats | **URL text**, **More**, **Links · Open or copy** | Chats › conversation › underlined URL | 2 | HTTP/HTTPS, www and bare-domain links (e.g. `unlinked.ai`) open directly. Message More › Links provides labeled Open link / Copy link actions; native long press and browser selection/context menus are preserved. See [message links](message-links.md). |
| `Chat` emoji send button | Chats | **Chat emoji** (the emoji itself where **Send** sits) | Chats › conversation › empty composer; Chats › conversation › More › **Chat emoji** | 1–2 | When nothing is typed or attached, the chat's emoji (default 🍓) sits where Send is. Tap sends it; press and hold swells it and sends it bigger on release (four sizes, one haptic tick per step). A lone emoji in the thread renders large without a bubble. More › **Chat emoji** changes the emoji for everyone in the chat. See [emoji send and tickle](emoji-send-and-tickle.md). |
| `Chat` tickle | Chats | **Tickle <name>** | Chats › conversation › More › Tickle <name> (direct chats); long-press or More on someone's message › Tickle <name> (any chat) | 2 | A WeChat-pat / Facebook-poke style nudge. Posts a centered line in the thread ("Jacob tickled you"), buzzes and shakes the person's open chat, and pushes a notification unless the chat is muted. Three-second cooldown per pair; bots cannot be tickled. See [emoji send and tickle](emoji-send-and-tickle.md). |
| `Chat` Save to Vision | Chats | **Save to Vision** / **Save selected text to Vision** | Chats › conversation › message **Actions** › Save to Vision | 3 | Scoped exception per Astra design coordinator: three taps from Chats, two once in the conversation. The message **Actions** step identifies the exact source message/selection for an explicit selected-content save. See [save usage and recovery](../README.md#assistant-context-and-save-to-vision). |
| `Chat` assistant context | OpenChat Agent | **Context: Universal** / **Context: This chat only** | Chats › pinned OpenChat Agent chat › composer context control | 2 | See [assistant context usage](../README.md#assistant-context-and-save-to-vision). |
| `Chat` history recovery | Chats | **Retry** | Chats › conversation row › Retry (after a load error) | 2 | See [message-loading recovery](../README.md#messages-and-stream). |
| App error recovery | Any screen | **Copy error**, **Try again** | Unexpected-error screen › Copy error | 1 | See [unexpected-error recovery](../README.md#unexpected-error-recovery). |
| `NewConversation` | Chats | **New message** | Chats header and desktop sidebar compose icon + "New message" (⌘N) | 1 | Search, one **New group** row, then **Recent** (your direct chats, newest first), **Friends** and **Everyone** (directory). Recent and Friends filter instantly while typing. No results: **Invite a person** and **Scan a code** (OpenChat-eo3n.2; both also on People). |
| Website recipient draft | Chats | **To** | Chats › New message › To | 2 | Enter a domain or page. **Ask my agent** reads the page for a private cited answer. **Find official representative** prepares a reviewed direct message when the domain has a verified OpenChat account. See [website recipients](website-recipient.md). |
| `InvitePerson` | People | **Invite a person** | Chats › People › Invite a person; Chats › New message › (no results) › Invite a person | 2 | Single-contact native picker with optional Contacts access; invitation preview, share sheet, WhatsApp draft, and copy link. Browser uses manual sharing. No contact matching or automatic send. |
| `Friends` | People | **Friends** / **Requests** | Chats › "People" row (opens Requests when the row shows a count) | 1 | Accepted friends, received/sent requests, Find people, Scan a code and Invite a person. Acceptance offers Message without sending a greeting. |
| `ScanQr` | People / Me | **Scan a code** | 1. Chats › People › "Scan a code"<br>2. New message › (no results) › "Scan a code"<br>3. Settings › Contacts › Scan QR | 2 | Native and browser scanner; see [card scanning usage and fallbacks](../apps/mobile/README.md#scan-an-openchat-card). |
| `ContactProfile` | People | **Profile** (screen: **Contact info**) | In-chat header tap; Chats › Friends/People/Search › Profile | 2 | View the visible official profile without starting a DM. Order: their layer first (avatar, name, headline, presence, groups in common), an icon action row (**Message** filled, then the friend state — **Add friend** / **Accept** / **Requested** / **Friends** — and **Ask my agent**), their **Links** (LinkedIn, X, website from their card; sent to accepted friends only), **Shared with you** (Stories this person shared with the viewer, each with **Respond**; enhanced mode only; hidden when empty), then the collapsed **Private to you** card (lock eyebrow + one-line summary) holding the private name, notes, importance, catch-up cadence and links to people, companies, ideas and projects; only the viewer ever sees it. **Report user** / **Block user** close the page. See [client usage](../apps/mobile/README.md#set-a-private-contact-name). |
| Contact agent request | People | **Ask [contact]’s agent** | Chats › direct chat › **Ask [contact]’s agent** or Contact info | 2 from Chats | Compose a question for the selected contact’s opted-in agent. The question and attributed reply appear in the direct chat’s Stream. **Message** opens the human chat. |
| Updates | People | **Updates** (section on Contact info) | Chats › conversation header or People › **Contact info** › Updates | 2 | Stream entries the person shared to their updates feed that you may read (public, plus private while they invite you), with topics from tags. **Copy public feed link (RSS)**. On someone else's profile: **Let [name] read your private updates** / **Stop [name] reading your private updates**; inviting shows their private RSS link once. See [updates feed](updates-feed.md). |
| Stream entry **Updates feed** | Stream | **Updates feed** (Not shared · Public updates · Private readers) | Stream › entry › edit | 2 | Explicit, per-entry sharing to your updates feed; the entry's tags are its topics. Never shared by default. See [updates feed](updates-feed.md). |
| `ContactProfile` private names | People | **Set private name** / **Edit private name** | Chats › Friends/People/Search › Profile › Private to you; or person chat › named header › Private to you | 3 | Inside the collapsed private card by design (OpenChat-eo3n.6), one tap past the two-tap rule like `PrivateThing`. See [private contact name usage](../apps/mobile/README.md#set-a-private-contact-name) and the [API/privacy contract](private-contact-names.md). |
| `PrivateThing` | People | **Private profile** / **Private notes** (item name) | Chats › People › (Friends, if Requests is selected) › **Private profile**; Contact Info › Private to you › a linked company, idea, project or person | 2–3 / 3 | One of the viewer's own saved things with its private notes and links; each link opens the next person or thing. The linked-thing door sits one tap past the two-tap rule by design. |
| `BeeperChats` | Chats | **Beeper chats** | Chats › **Beeper chats** (phone list and desktop sidebar) | 1 | Read-only source catalogue and explicit Mac connection approval. WhatsApp by default; optional existing iMessage account requires separate Mac-only approval. No sending, auto-enrollment or source installation. |
| `BeeperRead` | Chats | **Read from Beeper** | Chats › **Beeper chats** › selected source chat | 2 | Typed device authorization for one read job, waiting/sync/partial/completed status, and the saved Conversation / People / Asks / Memory reader. Refresh asks the Mac for a source read; a saved copy is not a successful refresh. |
| `BeeperReplies` | Chats | **Beeper replies** | Chats › **Beeper chats** › **Beeper replies** | 2 | Native-only explicit write grant, authenticated local target, reply review, durable original-Mac operation and signed status. Read grants never send; no auto-enrollment or write activation. |
| `ImportedChats` | Chats | **Imported chats** | Chats list row (phone) / Chats sidebar link (desktop), shown once you have an imported chat | 1 | Private, read-only copies of chats from other networks (WhatsApp first), each with its source and coverage. Nothing is sent and nobody in them is invited, notified or matched. See [imported chat mirrors](imported-chat-mirrors.md). |
| `ImportedChat` | Chats | **Conversation** / **People** / **Asks** / **Memory** (header: chat title) | Chats › Imported chats › a chat | 2 | Provenance strip (**Private to you · WhatsApp mirror · read-only**, as-of and coverage), a transcript without a composer, everyone in the chat with message counts and **Not linked to an OpenChat account**, and evidenced asks (subject, reporter, source messages) with your own status. **Memory** offers private searchable suggestions and exact source lookup; **Save this message** stores a reference in your private notes. |
| `ImportedPerson` | People | Participant name or **Unknown participant** | Chats › Imported chats › a chat › a name | 3 | Small profile for anyone in an imported chat, including people never on OpenChat: name source, facts and asks only as this chat evidences them, recent messages. Reached from a name, one tap past the two-tap rule like `PrivateThing`. |
| `CatchUp` | People | **Catch up** | Chats › New message › "Catch up" | 2 | People whose private catch-up date has passed, soonest first, with a Caught up action. Cadence is set on each person's Private to you card. |
| `CardEntry` | People | **Add friend** / **Save contact** | Profile › Scan a code › card; shared `/c/:token` link | 2 | Shows the public card and no-login vCard download. Sends an explicit friend request; pending and accepted states are shown on revisit. Old clients retain card-to-DM. |
| `PersonEntry` | People | **Add friend** | Chats › New message › "Add friend" beside a person; shared person link | 2 | Public person preview with an explicit request action; Message keeps its existing DM behavior. |
| `AgentOverlay` | OpenChat Agent | **OpenChat Agent** | 1. Profile › "OpenChat Agent" row<br>2. In-chat overflow menu › "OpenChat Agent"<br>3. Asks tab › "Tell OpenChat Agent"<br>4. Story viewer › "Ask OpenChat Agent"<br>5. Desktop sidebar footer robot button | 2 | Dedicated agent interface. Also reachable directly as a pinned chat row in Chats. |
| Agent replies (any chat) | OpenChat Agent | *(message content)* | Chats › pinned OpenChat Agent chat | 1 | Messages from bot senders render a small Markdown subset (bold, italic, code, lists, quotes, headings, links) with safe http(s) links; people's messages keep their exact characters. Identical link-preview cards under one message collapse to one (OpenChat-eo3n.5). |
| World Issue Tracker board creation (agent chat) | OpenChat Agent | **OpenChat Agent** | Chats › pinned OpenChat Agent chat | 1 | Ask to create a board; see [board creation usage](../README.md#create-a-world-issue-tracker-board). |
| Profile capture (`ContactProfile`, `PrivateThing`) | People | **Capture a private note**, **+ Add ask** | Chats › People › person / **Private profile** | 2 | Saves original privately before optional AI review; typed connections and standing asks retain source and recorder. Undo survives leaving/reloading the page. |
| Saved people (`Friends`) | People | **Saved people**, **+ Add person** | Chats › **People** › **Friends** (when Requests is selected) | 1 / 2 | See [saved-people usage, loading counts and retry](../README.md#saved-people). |
| Contextual agent | OpenChat Agent | **Ask agent** | Header **Ask agent**, conversation action, or profile capture | 1–2 | Visible page/person context; server resolves owner-readable records. Optional saved context is sent only to the private agent conversation and stays there. |
| `AsksList` | Me / Asks | **All asks** | Profile › **All asks** in every experience mode; bottom **Asks** tab in enhanced mode | 2 / 1 | Personal asks default to **My asks** with **For me**, **People’s asks**, search, closed history, lifecycle controls, source-conversation links and **Details & sources**. The first 200 matching records are explicitly labeled partial when truncated. Intended audience never claims effective publication. Legacy drafts, intentions and Stories remain typed inventory items; known activation IDs collapse duplicates. Partial source errors stay visible. See [grouped intention controls](context-intention-lifecycle.md#owner-controls). |
| `SharedAsks` | Me / Asks | **Shared with me** | Profile › **Shared with me** in basic or enhanced mode; All asks › **Shared with me** | 2 | Reads only active snapshots explicitly shared with the signed-in viewer. ACLs apply before cursor pagination. Account changes clear prior data; unavailable differs from empty. |
| `AskDetail` | Me / Asks | **Ask details** | Profile › All asks › **Details & sources** | 3 | Owner-only source receipts, recorded attribution, intended-versus-current audience and **Prepare publication** / **Review publication** / **Publish** / **Revoke publication**. Public or selected verified accounts see only the approved excerpt until revoked. Stable ask ID route works in the canonical native/web client; account changes clear prior owner data. |
| `StoryComposer` | Asks | **Share a Story** | Asks screen › "Share a Story"; Stories rail "+" button | 2 | Publish 24h stories, requests, and agent-only quiet searches to network. |
| `StoryViewer` | Asks | **Story** (Header: Author name) | Stories rail avatar tap | 1 | View network story, reply directly, or ask OpenChat Agent about it. |
| `SocialReview` | Asks | **Review** | Asks screen › "Review" card; AgentOverlay Review card | 2 | Review and approve/decline quiet match opportunities. |
| `Thoughts` | Stream | **Stream** | Bottom tab "Stream" | 1 | Personal entries; see [search, creation and actions](../README.md#messages-and-stream). Internal route names stay compatible. |
| `ConversationThoughts` | Stream | **Chat Stream** | In-chat overflow menu › "Stream for this chat" (full screen) | 2 | Compatibility door into [conversation content](conversation-content.md). |
| `Settings` | Settings | **Settings** | 1. Profile › "Settings" row<br>2. Desktop: sidebar avatar › account menu › **Settings**<br>3. Desktop shortcut (⌘,) | 2 | Account (Edit profile, email, **Sign out** — top card, no scrolling), experience mode, agent keys, theme, notifications, and legal info. |
| *(action)* `Sign out` | Me / Account | **Sign out** | 1. Profile › Account › Sign out<br>2. Settings › Account › Sign out<br>3. Desktop: sidebar avatar › account menu › **Sign out** | 2 | Clears the stored token and user, disconnects the socket, and returns to `Login`. The same word in the same places on phone, tablet, and desktop web; desktop adds the avatar menu because its avatar has no visible label. |
| *(action)* `Switch account` | Me / Account | **Switch account** | 1. Profile › Account › Switch account<br>2. Desktop: sidebar avatar › account menu › **Switch account** | 2 | Web only, when Ideaflow ID is enabled. App-local OpenChat sign-out, then Ideaflow sign-in with the provider's account chooser (`prompt=select_account`). |
| Offline chat | Chats | **Waiting to send**, **Retry**, **Remove** | Chats › conversation | 1–2 | Previously loaded history is available offline; text and replies queue on-device and resume on connection. Failed sends expose Retry/Remove. See [offline chat](offline-chat.md). |
| `Search` | Search | **Search** | Chats header magnifying glass; desktop shortcut (⌘K) | 1 | Search conversations and messages. |
| `BlockedUsers` | Settings | **Blocked users** | Settings › Legal & Account › Blocked users | 3 | Manage blocked contacts. |
| `Communities` | Chats | **Communities** | Chats › **Communities** (phone list or desktop sidebar) | 1 | Your communities, **Create community**, and **Join with invite**. No public directory or contact import. |
| `Community` | Chats | Community name | Chats › **Communities** › a community | 2 | **Announcements**, explicit **Join group**, member roles, and admin controls. Linking a group requires its owner and community admin, with explicit history-sharing confirmation. Leaving removes announcements access; existing group memberships are retained. |
| `GroupSettings` | Chats | **Group Info** | In-chat header tap on a group conversation | 2 | Group member roster and controls; Unlinked-managed groups follow the [community membership rules](../README.md#message-with-openchat-from-unlinked). |
| Stream display | Stream | **Compact view** | Personal Stream toolbar; chat conversation-content toolbar | 2 | Device-local display control; see [Stream usage](../README.md#messages-and-stream). |
| Link display | Settings | **Show links as text** | Settings › Appearance | 2 | Device-local; shows message and Stream text as written with nothing linked. See [links](message-links.md). |
| Message actions | Chats | **Actions** | Chats › conversation › message footer | 2 | Visible on phone and desktop; opens the same menu as message long-press. It does not expand message text. |
| Inline pin state | Stream | **Pinned**, **Unpin from chat** | Conversation Stream entry | — | Pinned cards show an icon and label for all viewers. The author or pinner can unpin from the chronological entry. |
| Story matching details | Stories | **Matching details (optional)** | Story composer | — | Advanced goal, seeks/brings and matching mode fields are collapsed initially; an imported intent draft reveals its existing details. Ordinary Stories require no Ask/Offer classification. |
| Stream entry actions | Stream | **Collapse entry** / **Expand entry**, **Copy link to original** | Stream entry actions (long-press or web right-click); tap a collapsed entry to expand | — | Entry-level actions after opening Stream; original-link action appears for entries with an original-message door. See [Stream usage](../README.md#messages-and-stream). |
| `OriginalMessage` | Stream | **Original message** | Chats › Stream › Original message; chat Stream entry | 2 | Exact accessible source and nearby messages; unavailable source gives no chat data. |
| Vision search | Stream | **From OpenChat**, **All my notes**, **Open in Vision** | Stream › search box (chips appear once Vision answers) | 1 | Owner's own Vision notes through the hub read bridge; falls back to Stream with **Vision unavailable — showing OpenChat Stream only**. See [Vision in your Stream](../README.md#vision-in-your-stream-and-chats). |
| Vision provenance caption | Chats | **from Vision** | Chats › conversation › your message sent from Vision | 1 | Sender's own copy only; recipients see a normal message. |
| `Compose` | Chats | **Message with OpenChat** | External Unlinked profile CTA or incoming compose link | 2 | See [compose usage](../README.md#message-with-openchat-from-unlinked) and [incoming-link contract](unlinked-compose-contract.md). |
| *(existing Chat)* Accepted Unlinked connection | Chats | Conversation participant name | Chats › participant's conversation | 1 | See [acceptance behavior](../README.md#message-with-openchat-from-unlinked) and [synchronization contract](unlinked-accepted-connections.md). |
| *(existing Chat)* Unlinked community | Chats | Community name | Chats › community conversation | 1 | Uses the normal inbox and chat; see [community membership rules](../README.md#message-with-openchat-from-unlinked) and [synchronization contract](unlinked-community-chat.md). |
| *(action)* `ContextWebhookSetup` | Agents | **External agent webhooks** | Chats › Agent drafts › Set up webhooks | 2 | See [owner consent and availability](context-webhooks.md). |
| `ContextReview` | Agents | **Agent drafts** | Chats list utility row (including collapsed desktop sidebar) | 1 | Owner-only hosted Context inbox, opt-in off by default. Anthropic processing disclosure, exact source/reply/destination/current audience review, separate explicit Publish to quiet Context. Edits create a new draft for review; current and future authorized conversation members can read published replies. |
| Machine agent | Chats | **Machine agent** | Chats › Machine agent | 1 | Pair an installed client, send an encrypted message, check a receipt, or forget its device key. Web shows native pairing instructions. |
| *(action)* `ConnectAgentLink` | Agents | **Connect an agent** | Chats list utility row; Profile; Settings | 1 | Opens the shared Ideaflow connection hub for OpenChat, Unlinked, and Notestream Vision. No connection status is inferred from API key existence. API keys and repeatable setup copy remain in Settings. |
| *(action)* `ConnectAgentLink` (detail) | Agents | **Connect Claude** | Settings; Profile; Agent keys | 2 | Opens Claude's Add custom connector dialog in the system browser, prefilled with the shared Ideaflow connector (`https://id.ideaflow.app/mcp`); the person clicks Add and approves on Ideaflow ID. iOS asks Safari directly (`x-safari-https`) because the Claude app cannot add connectors. A one-line ChatGPT note gives the same URL. |
| `ContextLane` | Stream | **Stream** | Chats › conversation › Stream (the Chat \| Stream switch) | 2 | See [conversation content](conversation-content.md) and [Ask/Offer tracking and lifecycle controls](context-intention-lifecycle.md). |

---

## Architectural Principles

1. **Doors hang from nouns, not feature builders.** Features are filed under user concepts (Me, People, Chats, Asks, Stream, Settings), not under whichever team or PR introduced them.
2. **Avatar is "Me".** The user's face in the chrome is the single entry point to everything about themselves (their card, their QR code, scanning others' codes, profile editing, agent, settings).
3. **OpenChat Agent is always an ordinary chat.** The assistant conversation is created server-side upon sign-in and pinned in Chats. The agent noun is never hidden behind `enhanced` mode; only the coordination layer (Asks, Stories, Review, quiet matching) is gated.
4. **Profile is the person, not a tool.** Profile leads with identity; the QR sits one tap away behind **Share profile**. Scanning someone else's code is contact management and lives on **People** (OpenChat-eo3n.7, matching iMessage, WhatsApp, Telegram and Messenger).

Unlinked profile → Message resolves the live profile owner and opens their normal Chat, reusing the existing direct conversation. Unclaimed profiles → Get an invite link → My card. This uses the existing OpenChat inbox and shared Ideaflow account; an embedded Unlinked web Messages surface reuses it.

| Messages in Unlinked web | Unlinked header → Messages; a member profile → Message | Canonical OpenChat inbox embedded with Unlinked presentation and the same conversation IDs/history/read state; `docs/unlinked-compose-contract.md` |

Unlinked profile and People search **Message** links carry the selected public profile through `/messages` into the normal embedded conversation. Compose is only a resolving/error/invite entry screen, with no separate message form. Generic compose links open New message. The verified recipient is selected automatically; Send remains explicit.

Web chat-stack secondary screens have a visible **Back** control, including Search, New message and the scanner. Back returns to the previous chat screen; without local stack history it opens Chats. Native navigation keeps its platform back/dismiss behavior.

### Agent setup (OpenChat-8apt)

Settings → Agent keys exposes the visible **New API key** action and the shared
**Agent setup · OpenChat + Unlinked** guide at `/agents`. The same guide is
readable at `/llms.txt` and `/AGENTS.md`; the existing `/about/connect-your-bot`
bookmark remains valid. Copy agent setup explains context and response shapes.

### Landing page session (OpenChat-en7a)

The public `/` page verifies the current browser's OpenChat session. Signed-in
visitors see **Signed in as [name]** and **Open OpenChat**; signed-out visitors
see **Sign in**. It refreshes on return and cross-tab sign-out. Agent setup links
to the shared `/agents` guide instead of maintaining separate MCP snippets.

### Oct 9 cleanup

Stream uses a single search/create entry point and note-first cards, with time
and Original message below the note. Settings, Profile, New message and People
are bounded to 720px. Agent keys uses an inline New API key action. People uses
consistent labeled buttons and marks private saved profiles Only you. Shared
Button, Chip and ListRow controls use instant hover/focus feedback without motion.

### Desktop secondary screens

Settings, Profile, Edit profile and New message keep the Chats sidebar at desktop
widths. Their existing screens occupy the detail pane, with a title and Back.
Selecting a sidebar chat returns to Chats and preserves the selected conversation.
Phone widths retain the existing stack headers and modal presentation.

Settings keeps Account first, then Agents. Experience and Appearance use one
radio style; Stories and quiet-search pause use native Switch controls. More
reveals Feedback, Data, Invite, About and Legal without hiding Sign out. Stream
and message metadata share the list/bubble/card time-formatting module.

### Chat Stream cards and composer

Chat → Stream uses **All**, **Saved** and **Back channel** filters. Back channel
posts show the author, real agent attribution, kind and relative time. More,
hover or long-press reveals actions; **Ask agents** requires an explicit press.
The quiet shared composer starts as one line and expands on focus. Private entry
remains a separate action labeled Only you; posting does not scan asks automatically.

### Desktop keyboard and Stream follow-up

The authenticated desktop shell owns one document keyboard listener. A focused
split layout registers its local menu/selection behavior; Search, Shortcuts,
Group settings and agent screens retain Escape and global navigation when no
split layout is focused. Phone/native keyboard behavior is unchanged.

Stream exact time appears on timestamp hover or focus and remains available on
tap. The composer keeps multiline mounted and grows with content up to 120px.
The card wrapper stays non-accessible so its nested controls remain separate;
native Button, Chip and ListRow retain pressed opacity. Dates older than a week
keep the shared short month/day contract, adding the year only when it differs.

| Message link | Chats → long-press a message → Copy link to message / Copy message ID | Any message, including attachment-only messages; link opens authenticated exact context, with Open chat. Membership is checked when opened; links do not share access. |
| Message status | Chat → hold any message → **Set status…** | Same states as Stream items: Open, Closed or No status, with **Visible to: This chat / Only me** (new statuses default to This chat). Shown as a compact chip under the message; “This chat” shares the same retry-safe owner capture through the Stream pin. |
| Ask their agent | Chat → hold another person’s message → **Ask {name}’s agent** | Their built-in OpenChat agent answers instantly in the chat, labelled “🤖 {name}’s OpenChat agent · not {name}”, from their public card and the notes they shared in that chat only. **Opt-in**: off until the owner turns it on in Auto replies (one-time prompt); $2/month cap and rate limits. |
| Ask my agent in a chat | Chat → type **@agent** in a message (offered as you type **@**), or Chat → **⋯** → **Ask @agent in this chat**, or hold your own message → **Ask my agent** | Your own built-in OpenChat agent answers in that chat, labelled “🤖 {you}’s OpenChat agent · not {you}”, from that chat’s recent messages and what you shared there only. The composer says before sending that everyone in the chat sees the answer. No opt-in needed (asking is your own act each time); your $2/month allowance and hourly limits apply. Not in bot or announcement chats. See [message actions](message-actions.md). |
| Auto-response rules | Chats → Profile → **Auto replies** → Auto-response rules (also Settings → Auto replies) | When away / from these people / about these words → my text or my agent’s reply. Draft for approval by default (drafts wait here with Send/Discard); Send automatically is an explicit per-rule choice and is labelled for the recipient. |
| Immediate agent reply | Chat → hold any message → Get agent reply now | Quotes the selected message to the owner’s private built-in OpenChat Agent and requests a reply. Nothing is sent to the original chat. |
| Auto replies | Chats → Profile → Auto replies | Existing Secretary configuration: enabled only by the owner, exact approved answers, visibly labeled replies, direct chats only. |
