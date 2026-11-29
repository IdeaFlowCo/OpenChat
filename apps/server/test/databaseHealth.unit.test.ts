import { EventEmitter } from 'node:events';
import express from 'express';
import neo4j, { Neo4jError } from 'neo4j-driver';
const newError = (message: string, code: string) => new Neo4jError(message, code, '50N42', 'general processing exception');
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  backoffMs, databaseUnavailableErrorHandler, getDatabaseStatus, installDatabaseOutageGuards, isDatabaseUnavailable,
  markDatabaseInitialized, noteDatabaseAvailable, noteDatabaseError, requireDatabase, resetDatabaseStatusForTests,
  retryWhileUnavailable, startDatabaseMonitor,
} from '../src/services/databaseHealth.js';

const unavailable = () => newError('Failed to connect to server. Caused by: connect ECONNREFUSED 127.0.0.1:7687', neo4j.error.SERVICE_UNAVAILABLE);
const refused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7687'), { code: 'ECONNREFUSED' });
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { resetDatabaseStatusForTests(); warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('tells an outage from a fault: only "could not reach the database" is retryable', () => {
  for (const error of [
    unavailable(), refused(), newError('session expired', neo4j.error.SESSION_EXPIRED),
    new Error('Connection acquisition timed out in 10000 ms.'), new Error('Pool is closed, it is no more able to serve requests.'),
    Object.assign(new Error('wrapped'), { cause: refused() }), new AggregateError([refused()], 'all attempts failed'),
    newError('db is starting', 'Neo.TransientError.General.DatabaseUnavailable'),
  ]) expect(isDatabaseUnavailable(error), String((error as Error).message)).toBe(true);
  for (const error of [
    newError('The client is unauthorized due to authentication failure.', 'Neo.ClientError.Security.Unauthorized'),
    newError('Invalid input', 'Neo.ClientError.Statement.SyntaxError'),
    newError('already exists: ECONNREFUSED is only text here', 'Neo.ClientError.Schema.ConstraintValidationFailed'),
    new TypeError("Cannot read properties of undefined (reading 'get')"), new Error('Message unavailable'), null, undefined, 'ECONNREFUSED', 42,
  ]) expect(isDatabaseUnavailable(error), String(error)).toBe(false);
});

it('tracks the outage: one log line going down, one coming back, and the state in between', () => {
  expect(getDatabaseStatus()).toMatchObject({ available: true, initialized: false, consecutiveFailures: 0 });
  expect(noteDatabaseError(new Error('a bug'))).toBe(false);
  expect(getDatabaseStatus().available).toBe(true);
  expect(noteDatabaseError(unavailable())).toBe(true);
  expect(noteDatabaseError(refused())).toBe(true);
  expect(getDatabaseStatus()).toMatchObject({ available: false, consecutiveFailures: 2 });
  noteDatabaseAvailable(); noteDatabaseAvailable();
  expect(getDatabaseStatus()).toMatchObject({ available: true, consecutiveFailures: 0 });
  const lines = warn.mock.calls.map(call => String(call[0]));
  expect(lines.filter(line => line.includes('unavailable ('))).toHaveLength(1);
  expect(lines.filter(line => line.includes('available again'))).toHaveLength(1);
  expect(lines.join('\n')).toContain('ServiceUnavailable');
  expect(lines.join('\n')).not.toContain('127.0.0.1');
});

it('answers 503 with Retry-After while the database is away or startup is unfinished, and passes otherwise', async () => {
  const app = express();
  app.get('/health/ready', requireDatabase, (_req, res) => { res.json({ status: 'ok' }); });
  app.use('/api', requireDatabase);
  app.get('/api/thing', (_req, res) => { res.json({ ok: true }); });
  app.get('/api/throws', () => { throw unavailable(); });
  app.get('/api/bug', () => { throw new Error('a real bug'); });
  app.use(databaseUnavailableErrorHandler);
  app.use((_e: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: 'server error' }); });

  const notReady = await request(app).get('/api/thing');
  expect(notReady.status).toBe(503);
  expect(notReady.body).toEqual({ error: 'OpenChat is temporarily unavailable. Please try again in a moment.', code: 'database_unavailable' });
  expect(notReady.headers['retry-after']).toBe('5');
  expect((await request(app).get('/health/ready')).status).toBe(503);

  markDatabaseInitialized();
  expect((await request(app).get('/api/thing')).status).toBe(200);
  expect((await request(app).get('/health/ready')).status).toBe(200);
  // A bug stays a 500 and does not mark the database down.
  expect((await request(app).get('/api/bug')).status).toBe(500);
  expect(getDatabaseStatus().available).toBe(true);
  // The first request to hit the outage is a 503 and flips the state, so the next ones are refused at the door.
  const first = await request(app).get('/api/throws');
  expect(first.status).toBe(503); expect(first.body.code).toBe('database_unavailable');
  expect(getDatabaseStatus().available).toBe(false);
  expect((await request(app).get('/api/thing')).status).toBe(503);
  noteDatabaseAvailable();
  expect((await request(app).get('/api/thing')).status).toBe(200);
});

it('startup waits out an outage with growing pauses, and stops at once on a real fault', async () => {
  expect([0, 1, 2, 3, 10, 99].map(n => backoffMs(n))).toEqual([1000, 2000, 4000, 8000, 30000, 30000]);
  const waits: number[] = []; let calls = 0;
  const value = await retryWhileUnavailable(async () => { if (++calls <= 6) throw (calls % 2 ? unavailable() : refused()); return 'ready'; }, { wait: async ms => { waits.push(ms); } });
  expect(value).toBe('ready'); expect(calls).toBe(7);
  expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
  expect(getDatabaseStatus().available).toBe(true);

  const fault = newError('The client is unauthorized due to authentication failure.', 'Neo.ClientError.Security.Unauthorized');
  let faultCalls = 0;
  await expect(retryWhileUnavailable(async () => { faultCalls++; throw fault; }, { wait: async () => { throw new Error('must not wait'); } })).rejects.toBe(fault);
  expect(faultCalls).toBe(1);
  // Shutting down ends the wait.
  await expect(retryWhileUnavailable(async () => { throw refused(); }, { wait: async () => undefined, stopped: () => true })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

it('the monitor notices an outage and a recovery without any request, probing more slowly while down', async () => {
  vi.useFakeTimers();
  let up = true; let probes = 0;
  const stop = startDatabaseMonitor(async () => { probes++; if (!up) throw refused(); }, { upMs: 1000, maxMs: 4000 });
  await vi.advanceTimersByTimeAsync(3100);
  expect(probes).toBe(3); expect(getDatabaseStatus().available).toBe(true);
  up = false;
  await vi.advanceTimersByTimeAsync(1000);
  expect(getDatabaseStatus().available).toBe(false);
  const atDown = probes;
  await vi.advanceTimersByTimeAsync(12_000);
  // 1s, 2s, 4s, 4s … instead of twelve probes.
  expect(probes - atDown).toBeGreaterThanOrEqual(3); expect(probes - atDown).toBeLessThanOrEqual(5);
  up = true;
  await vi.advanceTimersByTimeAsync(4100);
  expect(getDatabaseStatus().available).toBe(true);
  stop(); const after = probes;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(probes).toBe(after);
});

it('an unawaited failure caused by the outage never ends the process; any other still does', () => {
  const target = new EventEmitter(); const exit = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  installDatabaseOutageGuards(target as unknown as NodeJS.Process, exit);
  target.emit('unhandledRejection', unavailable());
  target.emit('uncaughtException', refused());
  expect(exit).not.toHaveBeenCalled();
  expect(getDatabaseStatus().available).toBe(false);
  target.emit('unhandledRejection', new TypeError('a bug'));
  target.emit('uncaughtException', new Error('another bug'));
  expect(exit.mock.calls).toEqual([[1], [1]]);
});
