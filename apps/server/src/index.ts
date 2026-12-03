import askPublicationsRoutes from './routes/askPublications.js';
import visionSaveRoutes from './routes/visionSave.js';
import visionBridgeRoutes, { visionSessionGuard } from './routes/visionBridge.js';
import { securityRateLimitMonitor } from './services/securityEvent.js';
import { createNginxProxyTrust } from './services/nginxProxyTrust.js';
import { startVisionReplyWorker } from './services/visionBridge.js';
import contextIntentionsRoutes from './routes/contextIntentions.js';
import conversationContentRoutes from './routes/conversationContent.js';
import contextWebhooksRoutes from './routes/contextWebhooks.js';
import { ensureContextWebhookIndexes,startContextWebhookWorker } from './services/contextWebhooks.js';
import unlinkedGroupRoutes from './routes/unlinkedGroups.js';
import unlinkedConnectionRoutes from './routes/unlinkedConnections.js';
import unlinkedMessagingRoutes from './routes/unlinkedMessaging.js';
import partnerGroupRoutes from './routes/partnerGroups.js';
import { isContextLaneEnabled } from './config/features.js';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { attachMachineRelay } from './websocket/machineRelay.js';
import { marked } from 'marked';
import { initDatabase, closeDatabase, getDriver } from './db.js';
import {
  databaseUnavailableErrorHandler, getDatabaseStatus, markDatabaseInitialized,
  requireDatabase, retryWhileUnavailable, startDatabaseMonitor,
} from './services/databaseHealth.js';
import authRoutes from './routes/auth.js';
import entryIntentsRoutes from './routes/entryIntents.js';
import chatRoutes from './routes/chat.js';
import communityRoutes from './routes/communities.js';
import {beeperOwnerRoutes,beeperRelayRoutes} from './routes/beeper.js';
import {beeperWriteOwnerRoutes,beeperWriteRelayRoutes} from './routes/beeperWrites.js';
import clientLogsRoutes from './routes/clientLogs.js';
import pushRoutes from './routes/push.js';
import legalRoutes from './routes/legal.js';
import aiRoutes from './routes/ai.js';
import thoughtsRoutes from './routes/thoughts.js';
import contextRoutes from './routes/context.js';
import agentKeysRoutes from './routes/agentKeys.js';
import { handleIdeaflowConnector, connectorOperationGuard } from './routes/ideaflowConnector.js';
import contextHostedRoutes from './routes/contextHosted.js';
import { ensureHostedContextIndexes, startHostedContextWorker } from './services/contextHosted.js';
import { agentReplyRouter, autoResponsesRouter } from './routes/profileAgent.js';
import { ensureProfileAgentIndexes } from './services/autoResponses.js';
import { createConnectorDelegation } from './routes/connectorDelegation.js';
import webhooksRoutes from './routes/webhooks.js';
import feedbackRoutes from './routes/feedback.js';
import assistantRoutes from './routes/assistant.js';
import secretaryRoutes from './routes/secretary.js';
import agentNetworkRoutes from './routes/agentNetwork.js';
import agentSocialLayerRoutes from './routes/agentSocialLayer.js';
import addMeCardRoutes from './routes/addMeCard.js';
import friendsRoutes from './routes/friends.js';
import privateGraphRoutes, { privateGraphBody } from './routes/privateGraph.js';
import { ensurePrivateGraphIndexes } from './services/privateGraph.js';
import privateNamesRoutes from './routes/privateNames.js';
import importedChatsRoutes, { exceptImportBody } from './routes/importedChats.js';
import { ensureAssistantUser } from './services/assistant.js';
import { ensureGroupbrainBotUser } from './services/groupbrainBot.js';
import { ensureWebhookIndex } from './services/webhookDispatch.js';
import { ensureVectorIndex } from './services/embeddings.js';
import { ensureAgentIntentIndexes, reconcileAgentDeliveries } from './services/agentNetwork.js';
import { ensureAgentSocialLayerIndexes } from './services/agentSocialLayer.js';
import { openapiSpec } from './openapi.js';
import agentDocsRouter from './routes/agentDocs.js';
import { setupChatSocket } from './websocket/chatHandler.js';
import { parseCorsOrigins } from './config/cors.js';
import { LEGACY_CHAT_ORIGIN, NEW_CHAT_ORIGIN, chatOriginForRequestHost } from './config/publicUrl.js';
import googleWebCallbackRoutes from './routes/googleWebCallback.js';
import ideaflowWebCallbackRoutes from './routes/ideaflowWebCallback.js';
import {
  sanitizeLegacyPublicDisplayNames,
} from './privacy/profilePrivacy.js';
import { resolveInvitePreview, InviteError } from './services/inviteEntry.js';
import { renderInviteActions } from './services/inviteLanding.js';
import { resolvePublicPersonProjection } from './services/publicEntryProjection.js';
import { resolveCardToken } from './services/addMeCard.js';
import { renderCardPage, renderCardUnavailablePage } from './services/addMeCardPage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '..', '.env'), override: true });

const connectorDelegation = createConnectorDelegation();

const app = express();

// One expiring Docker-DNS snapshot supplies both synchronous trust predicates.
const nginx = createNginxProxyTrust(process.env.OPENCHAT_TRUSTED_PROXY);
app.set('trust proxy', nginx.trust);
app.use(securityRateLimitMonitor);

const httpServer = createServer(app);
httpServer.once('close', nginx.close);

// CORS configuration
const allowedOrigins = [
  'http://localhost:29231',
  NEW_CHAT_ORIGIN,
  LEGACY_CHAT_ORIGIN,
  ...parseCorsOrigins(process.env.CORS_ORIGIN)
];

// Socket.io setup
const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true
  }
});

attachMachineRelay(io, undefined, nginx.trust);

// Middleware
app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or curl)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    callback(null, false);
  },
  credentials: true
}));
app.post('/api/connector/mcp', express.raw({ type:'application/json', limit:'7mb' }), handleIdeaflowConnector);
app.use(privateGraphBody);
// Imported chat payloads are parsed by their own route, after authentication, with a larger limit.
app.use(exceptImportBody(express.json()));
// Fail fast for the application API once an outage has been detected.
app.use('/api', requireDatabase);
app.use('/api', connectorOperationGuard);
// Vision partner sessions are deny-by-default (see routes/visionBridge.ts).
app.use('/api', visionSessionGuard);

// Health check
// Liveness: always 200 while the process runs, so a database outage never gets the
// server restarted. `status` and `database` say whether it can actually serve.
app.get('/health', (_req, res) => {
  const database = getDatabaseStatus();
  const serving = database.available && database.initialized;
  res.set('Cache-Control', 'no-store').json({
    status: serving ? 'ok' : 'degraded', timestamp: new Date().toISOString(),
    database: { available: database.available, initialized: database.initialized, since: database.since },
    capabilities: { contextLane: isContextLaneEnabled() },
  });
});
// Readiness: 503 while the database is away or startup has not finished.
app.get('/health/ready', requireDatabase, (_req, res) => { res.set('Cache-Control', 'no-store').json({ status: 'ok' }); });

// Project landing page (/, /about) and static brand assets. The application
// itself has one canonical responsive browser entry point at /app/.
const landingHtmlPath = path.join(__dirname, 'landing.html');
const landingIconPath = path.join(__dirname, 'landing-icon.png');
const landingQrPath = path.join(__dirname, 'qr-chat-ideaflow.svg');
app.get(['/', '/about'], (_req, res) => {
  res.sendFile(landingHtmlPath);
});
const faviconPath = path.join(__dirname, 'favicon.png');
const appleTouchIconPath = path.join(__dirname, 'apple-touch-icon.png');

app.get('/favicon.png', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(faviconPath);
});

app.get('/apple-touch-icon.png', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(appleTouchIconPath);
});

app.get('/about/icon.png', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(landingIconPath);
});
// Shareable QR for chat.ideaflow.app (OpenChat-84u). The checked-in SVG is
// stable between deployments, so cache it for one day.
app.get('/about/qr.svg', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Content-Type', 'image/svg+xml');
  res.sendFile(landingQrPath);
});

// Per-user "add me" landing page (OpenChat-qr-onboard). Reached when a
// non-installed user scans a personal QR (encoded as
// https://chat.ideaflow.app/u/<userId> or the legacy host). Renders a small SSR
// page that requires no JS to show the inviter's name + a clear sign-in / install
// CTA carrying the intent forward via ?intent=add-user&id=<id>.
//
// Once Associated Domains (OpenChat-84u.2) is enabled, installed-app
// users skip this page entirely — iOS opens OpenChat directly. This
// page is the no-app fallback.
app.get('/u/:userId', async (req, res, next) => {
  const userId = req.params.userId as string;
  if (!userId || userId.length < 4 || userId.length > 32) return next();
  const session = getDriver().session();
  try {
    const projection = await resolvePublicPersonProjection(session, userId);
    
    const safe = (s: string) => s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
      
    if (!projection) {
      const unavailableHtml = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#5664e2">
<title>User unavailable</title>
<style>
  :root { --bg:#0a0c18; --text:#f4f6ff; --text-dim:#9aa0c5; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:system-ui,sans-serif; text-align:center; padding:48px 24px; }
</style>
</head><body>
  <h2>User unavailable</h2>
  <p class="invite" style="color:var(--text-dim)">This user is not available or has hidden their profile.</p>
  <a href="/app/" style="color:#7c80ff;text-decoration:none">Open OpenChat</a>
</body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.status(404).send(unavailableHtml);
      return;
    }

    const { id, name, avatarUrl, isBot } = projection;
    const requestOrigin = chatOriginForRequestHost(req.get('host'));
    const initial = (name[0] || '?').toUpperCase();
    const intentQs = `?intent=add-user&id=${encodeURIComponent(id)}`;
    
    const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#5664e2">
<title>${safe(name)} on OpenChat</title>
<meta name="description" content="${safe(name)} wants to add you on OpenChat.">
<meta property="og:title" content="${safe(name)} on OpenChat">
<meta property="og:description" content="${safe(name)} wants to add you on OpenChat. Tap to start a conversation.">
<meta name="apple-itunes-app" content="app-id=6774991932, app-argument=${requestOrigin}/u/${encodeURIComponent(id)}">
<style>
  :root { --bg:#0a0c18; --surface:rgba(255,255,255,0.05); --border:rgba(255,255,255,0.10);
          --text:#f4f6ff; --text-dim:#9aa0c5; --accent:#7c80ff; --accent-bg:linear-gradient(135deg,#4f57e8 0%,#8a4cd8 100%); }
  * { box-sizing:border-box; }
  html,body { margin:0; background:var(--bg); color:var(--text); -webkit-font-smoothing:antialiased;
              font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif; line-height:1.5; }
  body::before { content:""; position:fixed; inset:0; z-index:-1;
    background:
      radial-gradient(700px 500px at 20% -10%,#2a2475 0%,transparent 60%),
      radial-gradient(600px 500px at 80% 110%,#6230a8 0%,transparent 55%),
      var(--bg); }
  .wrap { max-width:480px; margin:0 auto; padding:48px 24px; text-align:center; }
  .avatar { width:96px; height:96px; border-radius:50%; margin:0 auto 20px;
            background:var(--accent-bg); color:#fff; font-size:42px; font-weight:700;
            display:flex; align-items:center; justify-content:center;
            box-shadow:0 14px 30px rgba(124,128,255,0.35); }
  .name { font-size:24px; font-weight:700; margin:0 0 4px; letter-spacing:-0.01em; }
  .invite { color:var(--text-dim); font-size:15px; margin:0 0 32px; }
  .cta { display:block; padding:14px 22px; margin:10px 0; border-radius:12px;
         font-weight:600; font-size:15px; text-decoration:none; }
  .cta-primary { background:var(--accent-bg); color:#fff;
                 box-shadow:0 8px 20px rgba(124,128,255,0.4); }
  .cta-secondary { background:var(--surface); color:var(--text); border:1px solid var(--border); }
  .cta-tiny { font-size:13px; color:var(--text-dim); padding:8px; }
  .cta-tiny a { color:var(--accent); text-decoration:underline; }
  .footer { font-size:11px; color:var(--text-dim); margin-top:30px; }
  .footer a { color:var(--text-dim); }
</style>
</head><body>
<div class="wrap">
  ${avatarUrl
    ? `<img class="avatar" style="object-fit:cover" src="${safe(avatarUrl)}" alt="${safe(name)}">`
    : `<div class="avatar">${safe(initial)}</div>`}
  <h1 class="name">${safe(name)}${isBot ? ' <span style="font-size:13px;color:var(--text-dim)">· bot</span>' : ''}</h1>
  <p class="invite">wants to connect on OpenChat — tap below to start.</p>

  <a class="cta cta-primary" href="/app/${intentQs}">Open OpenChat · sign in</a>
  <a class="cta cta-secondary" href="/app/${intentQs}">Open on the web</a>
  <a class="cta cta-secondary" href="https://apps.apple.com/us/app/openchat-agentic-chat/id6774991932">Get the iOS app · App Store</a>

  <p class="cta-tiny">Already have OpenChat? <a href="openchat://user/${encodeURIComponent(id)}">Open the app directly</a></p>

  <div class="footer">
    <a href="/">${new URL(requestOrigin).hostname}</a> · <a href="/legal/privacy">Privacy</a> · <a href="/legal/terms">Terms</a>
  </div>
</div></body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(html);
  } catch (err) {
    console.error('/u/:userId render error:', err);
    next();
  } finally {
    await session.close();
  }
});

// AddMe card (OpenChat-whxy.2): the page a stranger lands on after scanning
// someone's "My card" QR. Tokenised and revocable, so the URL never carries
// the internal user id; only fields the owner opted into are rendered. With
// Universal Links (/c/* in the AASA) installed-app users open CardEntry in
// the app instead. no-store so a reset link stops rendering immediately.
app.get('/c/:token', async (req, res, next) => {
  const session = getDriver().session();
  try {
    const resolved = await resolveCardToken(session, req.params.token as string);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (!resolved) {
      res.status(404).send(renderCardUnavailablePage());
      return;
    }
    res.send(renderCardPage(resolved.card, req.params.token as string, chatOriginForRequestHost(req.get('host'))));
  } catch (err) {
    console.error('/c/:token render error:', err);
    next();
  } finally {
    await session.close();
  }
});

// Apple App Site Association (OpenChat-84u.1). Enables Universal Links so
// tapping either OpenChat host's /i/<token> or /u/<id> in Messages /
// Mail / Safari opens the native OpenChat app when installed, instead of
// landing in mobile Safari. Apple fetches this file once when the app is
// installed and caches it.
//
// MUST be served:
//   - at /.well-known/apple-app-site-association (no extension in URL)
//   - with Content-Type: application/json
//   - over HTTPS (we're behind Cloudflare → nginx, so this is fine)
//   - without redirects
const aasaPath = path.join(__dirname, 'well-known', 'apple-app-site-association.json');
app.get('/.well-known/apple-app-site-association', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(aasaPath);
});

// /about/connect-your-bot — agent integration guide (OpenChat-7c9).
// Rendered once at startup from docs/connect-your-bot.md so updates only need
// a redeploy, not new route code. Wrapped in the same dark-violet shell as
// the landing page for visual continuity.
const connectBotMdPath = path.join(__dirname, 'docs', 'connect-your-bot.md');
let connectBotHtmlCache: string | null = null;
function renderConnectBotHtml(): string {
  if (connectBotHtmlCache) return connectBotHtmlCache;
  let body = '';
  try {
    const md = readFileSync(connectBotMdPath, 'utf8');
    body = marked.parse(md, { async: false }) as string;
  } catch (e) {
    body = `<p>Failed to load docs: ${(e as Error).message}</p>`;
  }
  connectBotHtmlCache = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#5664e2">
<title>Connect your agent — OpenChat</title>
<meta name="description" content="Set up bi-directional MCP access to OpenChat. Claude Desktop, Cursor, Codex CLI, Claude Code — all supported via one config snippet.">
<style>
  :root { --bg:#0a0c18; --surface:rgba(255,255,255,0.04); --border:rgba(255,255,255,0.10);
          --text:#f4f6ff; --text-dim:#9aa0c5; --accent:#7c80ff; --accent-2:#ad6cff;
          --code-bg:#0f1230; --code-border:rgba(255,255,255,0.08); }
  * { box-sizing:border-box; }
  html,body { margin:0; background:var(--bg); color:var(--text);
              font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;
              -webkit-font-smoothing:antialiased; line-height:1.6; }
  body::before { content:""; position:fixed; inset:0; z-index:-1;
    background:
      radial-gradient(900px 600px at 20% -10%,#2a2475 0%,transparent 60%),
      radial-gradient(800px 500px at 80% 10%,#6230a8 0%,transparent 55%),
      var(--bg); }
  .wrap { max-width:780px; margin:0 auto; padding:24px; }
  .nav { padding:16px 0 32px; display:flex; align-items:center; gap:12px; }
  .nav img { width:32px; height:32px; border-radius:8px; }
  .nav a { color:var(--text-dim); text-decoration:none; font-weight:500; font-size:14px; }
  .nav a:hover { color:var(--text); }
  .nav .sep { color:var(--text-dim); opacity:0.4; }
  .doc { padding:8px 0 64px; overflow-wrap:anywhere; }
  .doc table { display:block; max-width:100%; overflow-x:auto; }
  h1 { font-size:clamp(28px,4vw,40px); letter-spacing:-0.02em; margin:0 0 24px;
       background:linear-gradient(180deg,#fff 0%,#c8cbff 130%);
       -webkit-background-clip:text; background-clip:text; color:transparent; }
  h2 { font-size:22px; margin:36px 0 12px; letter-spacing:-0.01em; color:var(--text); }
  h3 { font-size:18px; margin:28px 0 10px; color:var(--text); }
  h4 { font-size:15px; margin:18px 0 8px; color:var(--text-dim); }
  p, li { color:var(--text); }
  a { color:var(--accent); }
  a:hover { color:#b9bcff; }
  hr { border:none; border-top:1px solid var(--border); margin:36px 0; }
  code { background:var(--code-bg); padding:2px 6px; border-radius:5px;
         font-size:0.9em; border:1px solid var(--code-border);
         font-family:"SF Mono",Menlo,Consolas,monospace; }
  pre { background:var(--code-bg); padding:16px 18px; border-radius:10px;
        border:1px solid var(--code-border); overflow-x:auto; margin:16px 0;
        font-size:13px; line-height:1.5; }
  pre code { background:transparent; padding:0; border:none; font-size:13px; }
  table { width:100%; border-collapse:collapse; margin:16px 0; font-size:14px; }
  th, td { padding:10px 14px; border-bottom:1px solid var(--border); text-align:left; }
  th { color:var(--text-dim); font-weight:600; font-size:12px; letter-spacing:0.05em; text-transform:uppercase; }
  blockquote { margin:16px 0; padding:12px 16px; border-left:3px solid var(--accent);
               background:var(--surface); border-radius:0 8px 8px 0; color:var(--text-dim); }
  ul, ol { padding-left:24px; }
  li { margin:6px 0; }
</style>
</head><body>
<div class="wrap">
  <nav class="nav">
    <a href="/about"><img src="/about/icon.png" alt="OpenChat"></a>
    <a href="/about">Home</a>
    <span class="sep">·</span>
    <a href="/about/connect-your-bot">Connect your agent</a>
    <span class="sep">·</span>
    <a href="https://github.com/IdeaFlowCo/OpenChat/tree/main/apps/mcp-server" target="_blank" rel="noopener">MCP Server</a>
  </nav>
  <article class="doc">
${body}
  </article>
</div>
</body></html>`;
  return connectBotHtmlCache;
}
app.use('/agents', agentDocsRouter);
app.get(['/agents', '/about/connect-your-bot'], (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('html').send(renderConnectBotHtml());
});

// Public machine-readable onboarding uses the same source as the human guide.
app.get(['/llms.txt', '/AGENTS.md'], (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('text/plain').send(readFileSync(connectBotMdPath, 'utf8'));
});

// One canonical responsive client. The same React Native Web export renders
// compact, tablet, or split-pane layouts based on the available width and the
// user's saved preference.
const appDistPath = path.join(__dirname, '..', '..', '..', 'client-app', 'dist');
// Public provenance belongs to the same immutable client export as /app/.
app.get('/version.json', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(appDistPath, 'version.json'), err => { if (err) next(err); });
});
app.use('/app', (_req, res, next) => {
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://www.unlinked.ai");
  next();
}, express.static(appDistPath));
app.get(/^\/app(\/|$)/, (_req, res, next) => {
  res.sendFile(path.join(appDistPath, 'index.html'), (err) => {
    if (err) next();
  });
});

// Old browser entry points remain valid bookmarks, but now converge on the
// one responsive app. Preserve both the suffix and query string so links from
// older clients keep their intent payloads.
app.get(/^\/(m|d|legacy)(\/|$)/, (req, res) => {
  const canonicalPath = req.path.replace(/^\/(m|d|legacy)(?=\/|$)/, '/app');
  const query = req.originalUrl.slice(req.path.length);
  res.redirect(308, `${canonicalPath === '/app' ? '/app/' : canonicalPath}${query}`);
});

// Google only accepts an exactly registered redirect URI. Production's web
// OAuth client is registered for /auth/google/callback, while the RN-web app
// handles the returned code and state at /app/. Keep the destination fixed and
// copy only OAuth response fields so this endpoint cannot become an open
// redirect. The 302 is intentional: this is the completion of a GET flow and
// must not be cached as a permanent route change.
app.use(googleWebCallbackRoutes);
app.use(ideaflowWebCallbackRoutes);

// API routes
app.use('/api', connectorDelegation.guard);
app.use('/api/connector-delegations', connectorDelegation.routes);
app.use('/api/auth', authRoutes);
app.use('/api/chat/context-hosted', contextHostedRoutes);
app.use('/api/chat/agent-reply', agentReplyRouter);
app.use('/api/auto-responses', autoResponsesRouter);
app.use('/api/chat/context-webhooks', contextWebhooksRoutes);
app.use('/api/chat', contextIntentionsRoutes);
app.use('/api/chat', conversationContentRoutes);
app.use('/api/chat', contextRoutes);
app.use('/api/communities', communityRoutes);
app.use('/api/beeper/write-relay',beeperWriteRelayRoutes);
app.use('/api/beeper/relay',beeperRelayRoutes);
app.use('/api/beeper',beeperWriteOwnerRoutes);
app.use('/api/beeper',beeperOwnerRoutes);
app.use('/api', entryIntentsRoutes);
app.use('/api', unlinkedMessagingRoutes);
app.use('/api', unlinkedGroupRoutes);
app.use('/api', partnerGroupRoutes);
app.use('/api', unlinkedConnectionRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/client-logs', clientLogsRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/thoughts', thoughtsRoutes);
app.use('/api/agent-keys', agentKeysRoutes);
app.use('/api/webhooks', webhooksRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/assistant', assistantRoutes);
// Partner session + handle resolver first: the Save router refuses agent principals.
app.use('/api', visionBridgeRoutes);
app.use('/api/vision', visionSaveRoutes);
app.use('/api/secretary', secretaryRoutes);
app.use('/api', agentNetworkRoutes);
app.use('/api', agentSocialLayerRoutes);
app.use('/api/card', addMeCardRoutes);
app.use('/api/friends', friendsRoutes);
app.use('/api/private', privateGraphRoutes);
app.use('/api', askPublicationsRoutes);
app.use('/api/private-names', privateNamesRoutes);
app.use('/api/imported-chats', importedChatsRoutes);

// API reference (openchat-8md.1) — public spec + Redoc docs page.
app.get('/api/openapi.json', (_req, res) => res.json(openapiSpec));
app.get('/api/docs', (_req, res) => {
  res.type('html').send(
    '<!doctype html><html><head><title>OpenChat API</title><meta charset="utf-8"/>' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"/></head>' +
      '<body><redoc spec-url="/api/openapi.json"></redoc>' +
      '<script src="https://cdn.redoc.ly/redoc/latest/bundles/redoc.standalone.js"></script>' +
      '</body></html>'
  );
});

// Legal pages (OpenChat-wfz)
app.use('/legal', legalRoutes);

// Make io available to HTTP route handlers (e.g. to emit conversation:created
// when a new conversation is created via POST /api/chat/conversations).
app.set('io', io);

// Setup WebSocket handlers
setupChatSocket(io);

// Group invite deep-link: native clients may intercept /i/<token> as a
// Universal Link. Browsers converge on /app/ with an explicit post-auth
// intent so Google OAuth can return to the one registered callback URL.
app.get('/i/:token', async (req, res, next) => {
  const token = req.params.token;
  if (!token) return next();
  const session = getDriver().session();
  let groupTitle = 'OpenChat Group';
  let desc = 'Join this group on OpenChat';
  
  const safe = (s: string) => s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  try {
    const preview = await resolveInvitePreview(session, token);
    if (preview.conversationTitle) {
      groupTitle = preview.conversationTitle;
    }
    const count = preview.memberCount;
    desc = `Join ${groupTitle} with ${count} ${count === 1 ? 'member' : 'members'} on OpenChat`;

    const requestOrigin = chatOriginForRequestHost(req.get('host'));
    const encodedToken = encodeURIComponent(token).replace(/'/g, '%27');
    const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#5664e2">
<title>Join ${safe(groupTitle)}</title>
<meta name="description" content="${safe(desc)}">
<meta property="og:title" content="Join ${safe(groupTitle)} on OpenChat">
<meta property="og:description" content="${safe(desc)}">
<meta name="apple-itunes-app" content="app-id=6774991932, app-argument=${requestOrigin}/i/${encodedToken}">
<style>
  :root { --bg:#0a0c18; --surface:rgba(255,255,255,0.05); --border:rgba(255,255,255,0.10);
          --text:#f4f6ff; --text-dim:#9aa0c5; --accent:#7c80ff; --accent-bg:linear-gradient(135deg,#4f57e8 0%,#8a4cd8 100%); }
  * { box-sizing:border-box; }
  html,body { margin:0; background:var(--bg); color:var(--text); -webkit-font-smoothing:antialiased;
              font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif; line-height:1.5; }
  body::before { content:""; position:fixed; inset:0; z-index:-1;
    background:
      radial-gradient(700px 500px at 20% -10%,#2a2475 0%,transparent 60%),
      radial-gradient(600px 500px at 80% 110%,#6230a8 0%,transparent 55%),
      var(--bg); }
  .wrap { max-width:480px; margin:0 auto; padding:48px 24px; text-align:center; }
  .title { font-size:24px; font-weight:700; margin:0 0 4px; letter-spacing:-0.01em; }
  .invite { color:var(--text-dim); font-size:15px; margin:0 0 32px; }
  .cta { display:block; padding:14px 22px; margin:10px 0; border-radius:12px;
         font-weight:600; font-size:15px; text-decoration:none; }
  .cta-primary { background:var(--accent-bg); color:#fff;
                 box-shadow:0 8px 20px rgba(124,128,255,0.4); }
  .cta-secondary { background:var(--surface); color:var(--text); border:1px solid var(--border); }
  .cta-tiny { font-size:13px; color:var(--text-dim); padding:8px; }
  .cta-tiny button { padding:0; border:0; background:none; color:var(--accent);
                     font:inherit; text-decoration:underline; cursor:pointer; }
  .footer { font-size:11px; color:var(--text-dim); margin-top:30px; }
  .footer a { color:var(--text-dim); }
</style>
</head><body>
<div class="wrap">
  <h1 class="title">${safe(groupTitle)}</h1>
  <p class="invite">${safe(desc)}</p>

  ${renderInviteActions(token)}

  <div class="footer">
    <a href="/">${new URL(requestOrigin).hostname}</a> · <a href="/legal/privacy">Privacy</a> · <a href="/legal/terms">Terms</a>
  </div>
</div>
<script>
  function copyInvite() {
    if (!navigator.clipboard?.writeText) {
      alert('Copy unavailable here. Return to this page after installing OpenChat.');
      return;
    }
    navigator.clipboard.writeText('openchat://invite/${encodedToken}').then(function() {
      alert('Invite link copied. Paste it at sign-in after installing OpenChat.');
    }).catch(function() {
      alert('Copy unavailable here. Return to this page after installing OpenChat.');
    });
  }
</script>
</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(html);
  } catch (error: any) {
    if (error instanceof InviteError) {
      const unavailableHtml = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#5664e2">
<title>Invite unavailable</title>
<style>
  :root { --bg:#0a0c18; --text:#f4f6ff; --text-dim:#9aa0c5; }
  body { margin:0; background:var(--bg); color:var(--text); font-family:system-ui,sans-serif; text-align:center; padding:48px 24px; }
</style>
</head><body>
  <h2>Invite unavailable</h2>
  <p class="invite" style="color:var(--text-dim)">${safe(error.message)}</p>
  <a href="/app/" style="color:#7c80ff;text-decoration:none">Open OpenChat</a>
</body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.status(error.status).send(unavailableHtml);
      return;
    }
    console.error('Error fetching invite for unfurl:', error);
    next();
  } finally {
    await session.close();
  }
});

// SPA fallback - serve the canonical responsive client for non-API routes.
app.use((_req, res) => {
  res.sendFile(path.join(appDistPath, 'index.html'));
});

// Error notifier (must come AFTER the SPA fallback, BEFORE any final
// app.use). Pushes 5xx errors to Slack via SLACK_ERROR_WEBHOOK_URL with
// in-memory rate limiting so a tight loop can't flood the channel.
// Wrapping this around an error-middleware signature (4 args) means it
// only catches errors that are `next(err)`'d — non-error normal traffic
// flows through untouched. See server/src/services/errorNotifier.ts.
import { errorNotifierMiddleware } from './services/errorNotifier.js';
// A database outage that reaches here as a thrown error is a 503, and is not paged as a server error.
app.use(databaseUnavailableErrorHandler);
app.use(errorNotifierMiddleware);

// Start server
const PORT = parseInt(process.env.PORT || '41851', 10);

let stopContextWebhookWorker: (()=>void) | undefined;
let stopHostedContextWorker: (()=>void) | undefined;
let stopVisionReplyWorker: (()=>void) | undefined;
let stopDatabaseMonitor: (()=>void) | undefined;
let shuttingDown = false;

/** Schema and indexes. Every statement is IF NOT EXISTS, so the whole block is safe to run again. */
async function prepareDatabase() {
  await initDatabase();
  await ensureContextWebhookIndexes(getDriver());
  await ensureHostedContextIndexes(getDriver());
  await ensureProfileAgentIndexes(getDriver());
}

async function probeDatabase() {
  const session = getDriver().session();
  try {
    await session.run('RETURN 1');
  } finally {
    await session.close();
  }
}

/** A startup step the server can run without: logged, and never fatal. */
async function optionalStep(label: string, step: () => Promise<unknown>) {
  try {
    await retryWhileUnavailable(step, { stopped: () => shuttingDown });
    console.log(`${label} ensured`);
  } catch (error) {
    if (!shuttingDown) console.error(`Failed to ensure ${label}:`, error);
  }
}

async function start() {
  // Listen first. While the database is away the server answers /health (degraded) and
  // 503 for the API; it must not exit and be restarted in a loop until the database returns.
  await new Promise<void>((resolve) => {
    httpServer.listen(PORT, () => {
      console.log(`OpenChat server running on http://localhost:${PORT}`);
      console.log(`WebSocket server ready`);
      resolve();
    });
  });
  try {
    // Waits with backoff for as long as the database is unreachable. Any other failure
    // (a rejected credential, a broken statement) is a fault to fix and still ends startup.
    await retryWhileUnavailable(prepareDatabase, { stopped: () => shuttingDown });
    console.log('Connected to Neo4j database');
    const sanitizedNames = await retryWhileUnavailable(sanitizeLegacyPublicDisplayNames, { stopped: () => shuttingDown });
    if (sanitizedNames > 0) console.log(`Replaced ${sanitizedNames} legacy email-like display name(s)`);

    // In-app Assistant bot (openchat-bfn.3): ensure the singleton bot User
    // exists so direct conversations can include it.
    await optionalStep('Assistant bot user', ensureAssistantUser);
    // GroupBrain external bot (openchat bot-channel): ensure a dedicated bot
    // User (distinct id from the in-app assistant) exists so groupbrain's DMs
    // and rooms are its own identity.
    await optionalStep('GroupBrain bot user', ensureGroupbrainBotUser);
    await optionalStep('Webhook owner index', ensureWebhookIndex);
    await optionalStep('Agent intent indexes', async () => {
      await ensureAgentIntentIndexes();
      await ensureAgentSocialLayerIndexes();
      await reconcileAgentDeliveries(io);
    });
    await optionalStep('Private graph indexes', ensurePrivateGraphIndexes);
    // Semantic search (openchat-bfn.2): idempotently create the Message
    // embedding vector index. Non-fatal — keyword search works regardless.
    await optionalStep('Message embedding vector index', ensureVectorIndex);
    if (shuttingDown) return;
    stopContextWebhookWorker = startContextWebhookWorker(getDriver());
    stopHostedContextWorker = startHostedContextWorker(getDriver());
    stopVisionReplyWorker = startVisionReplyWorker(getDriver());
    markDatabaseInitialized();
    stopDatabaseMonitor = startDatabaseMonitor(probeDatabase);
  } catch (error) {
    if (shuttingDown) return;
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('Shutting down...');
  shuttingDown = true;
  stopDatabaseMonitor?.();
  stopContextWebhookWorker?.();
  stopHostedContextWorker?.();
  stopVisionReplyWorker?.();
  await closeDatabase();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('Shutting down...');
  shuttingDown = true;
  stopDatabaseMonitor?.();
  stopContextWebhookWorker?.();
  stopHostedContextWorker?.();
  stopVisionReplyWorker?.();
  await closeDatabase();
  process.exit(0);
});

start();
