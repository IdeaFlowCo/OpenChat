import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * A simulated database-down window against the real server process.
 *
 * The server talks to a real Neo4j through a small TCP proxy owned by this
 * test. Closing the proxy is the outage (connection refused, live connections
 * dropped); reopening it is the recovery. On 2026-11-27 a two-minute restart
 * of the shared database coincided with ten server restarts. Socket presence
 * writes could reject unhandled, and schema setup exited when startup failed.
 */
const uri = process.env.NEO4J_TEST_URI;
const user = process.env.NEO4J_TEST_USER;
const password = process.env.NEO4J_TEST_PASSWORD;
const testConfig = uri && user && password ? { uri, user, password } : undefined;
const integration = testConfig ? describe.sequential : describe.skip;
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JWT_SECRET = 'database-outage-test-secret';
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = net.createServer(); probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); });
});

integration('the server survives a database outage', () => {
  let upstream: URL;
  let proxyPort = 0, appPort = 0;
  let proxy: net.Server | undefined; let pipes = new Set<net.Socket>();
  let child: ChildProcess | undefined; let output = ''; let exit: { code: number | null; signal: string | null } | null = null;
  let socket: ClientSocket | undefined;
  let other: ClientSocket | undefined;
  let childExited: Promise<void> | undefined;

  const databaseUp = () => new Promise<void>((resolve, reject) => {
    proxy = net.createServer(client => {
      const server = net.connect(Number(upstream.port || 7687), upstream.hostname);
      pipes.add(client); pipes.add(server);
      const end = () => { client.destroy(); server.destroy(); pipes.delete(client); pipes.delete(server); };
      client.on('error', end); server.on('error', end); client.on('close', end); server.on('close', end);
      client.pipe(server); server.pipe(client);
    });
    proxy.on('error', reject);
    proxy.listen(proxyPort, '127.0.0.1', () => resolve());
  });
  const databaseDown = () => new Promise<void>(resolve => {
    for (const pipe of pipes) pipe.destroy();
    pipes = new Set();
    if (!proxy) { resolve(); return; }
    proxy.close(() => resolve()); proxy = undefined;
  });
  const http = async (pathname: string, token?: string) => {
    const res = await fetch(`http://127.0.0.1:${appPort}${pathname}`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(20_000) });
    let body: any = null; try { body = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, body, retryAfter: res.headers.get('retry-after') };
  };
  const until = async (label: string, check: () => Promise<boolean>, ms = 60_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (exit) throw new Error(`server exited (${JSON.stringify(exit)}) while waiting for: ${label}\n${output.slice(-1500)}`);
      try { if (await check()) return; } catch { /* not yet */ }
      await wait(300);
    }
    throw new Error(`timed out waiting for: ${label}\n${output.slice(-1500)}`);
  };
  const token = jwt.sign({ userId: `outage-user-${Date.now()}`, email: 'outage@example.test' }, JWT_SECRET);
  const connect = (clientToken: string) => ioClient(`http://127.0.0.1:${appPort}`, {
    auth: { token: clientToken }, transports: ['websocket'], reconnection: false, timeout: 5000,
  });
  const connected = (client: ClientSocket) => new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
  });
  const ack = (event: string, payload: unknown) => new Promise<any>(resolve => {
    const timer = setTimeout(() => resolve({ timedOut: true }), 25_000);
    socket!.emit(event, payload, (answer: unknown) => { clearTimeout(timer); resolve(answer); });
  });

  beforeAll(async () => {
    if (!testConfig) throw new Error('Neo4j test configuration is incomplete');
    upstream = new URL(testConfig.uri.replace(/^(bolt|neo4j)(\+s{1,2})?:/, 'http:'));
    proxyPort = await freePort(); appPort = await freePort();
    // Start with the database DOWN: the old server exited here and was restarted in a loop.
    child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NEO4J_URI: `bolt://127.0.0.1:${proxyPort}`, NEO4J_USER: testConfig.user, NEO4J_PASSWORD: testConfig.password, PORT: String(appPort), JWT_SECRET, NODE_ENV: 'test', SLACK_ERROR_WEBHOOK_URL: '' },
    });
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    childExited = new Promise(resolve => {
      child!.once('close', (code, signal) => { exit = { code, signal }; resolve(); });
    });
    await until('the server to listen', async () => (await http('/health')).status === 200, 90_000);
  }, 120_000);

  afterAll(async () => {
    socket?.disconnect();
    other?.disconnect();
    if (child && !exit) { child.kill('SIGKILL'); await childExited; }
    await databaseDown();
  });

  it('starts while the database is down: alive, degraded, and 503 for the API', async () => {
    const health = await http('/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('degraded');
    expect(health.body.database).toMatchObject({ initialized: false });
    const api = await http('/api/chat/conversations', token);
    expect(api.status).toBe(503);
    expect(api.body).toEqual({ error: 'OpenChat is temporarily unavailable. Please try again in a moment.', code: 'database_unavailable' });
    expect(api.retryAfter).toBe('5');
    expect((await http('/health/ready')).status).toBe(503);
    // It keeps waiting; it does not exit.
    await wait(4000);
    expect(exit).toBeNull();
    expect((await http('/health')).body.status).toBe('degraded');
  }, 60_000);

  it('finishes startup by itself when the database appears', async () => {
    await databaseUp();
    await until('health ok', async () => (await http('/health')).body?.status === 'ok', 120_000);
    expect((await http('/health/ready')).status).toBe(200);
    const api = await http('/api/chat/conversations', token);
    expect(api.status).toBe(200);
    expect(exit).toBeNull();
  }, 150_000);

  it('stays up through an outage: heartbeats and presence no longer end the process', async () => {
    socket = connect(token);
    await connected(socket);
    socket.emit('heartbeat');
    await wait(500);

    await databaseDown();
    const firstRead = await http('/api/chat/conversations', token);
    expect(firstRead.status).toBe(503);
    expect(firstRead.body.code).toBe('database_unavailable');

    // Exercise all presence paths while the database is away.
    for (let i = 0; i < 6; i++) { socket.emit('heartbeat'); socket.emit('presence:update', { status: 'away' }); socket.emit('presence:update'); await wait(500); }
    await until('health degraded', async () => (await http('/health')).body?.status === 'degraded', 30_000);
    expect(exit).toBeNull();
    expect(socket.connected).toBe(true);

    const health = await http('/health');
    expect(health.status).toBe(200);
    expect(health.body.database.available).toBe(false);
    const api = await http('/api/chat/conversations', token);
    expect(api.status).toBe(503); expect(api.body.code).toBe('database_unavailable');
    // A send over the socket is answered with an error, not silence and not a crash.
    const sent = await ack('message:send', { conversationId: 'no-such-conversation', content: 'Synthetic: during the outage' });
    expect(sent.timedOut).toBeUndefined();
    expect(sent.success).toBeUndefined();
    expect(typeof sent.error).toBe('string');
    // A second client disconnecting writes presence too.
    const otherToken = jwt.sign({ userId: 'outage-peer', email: 'peer@example.test' }, JWT_SECRET);
    other = connect(otherToken);
    await connected(other);
    other.disconnect();
    await wait(3000);
    expect(exit).toBeNull();
  }, 120_000);

  it('recovers by itself when the database returns, in the same process', async () => {
    const pid = child!.pid;
    await databaseUp();
    await until('health ok again', async () => (await http('/health')).body?.status === 'ok', 60_000);
    await until('the API to answer again', async () => (await http('/api/chat/conversations', token)).status === 200, 60_000);
    expect(exit).toBeNull();
    expect(child!.pid).toBe(pid);
    expect(socket!.connected).toBe(true);
    // The outage was logged once each way, by error class, and nothing was reported as uncaught.
    expect(output).toMatch(/\[database\] unavailable \(/);
    expect(output).toMatch(/\[database\] available again/);
    expect(output).not.toMatch(/Uncaught exception|Unhandled promise rejection|triggerUncaughtException/);
  }, 150_000);
});
