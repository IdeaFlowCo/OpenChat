import { Neo4jError } from 'neo4j-driver';
import type { NextFunction, Request, Response } from 'express';

/** Driver and socket error codes that mean "not reachable right now", never "your query is wrong". */
const UNAVAILABLE_CODES = new Set([
  'ServiceUnavailable', 'SessionExpired',
  'Neo.TransientError.General.DatabaseUnavailable', 'Neo.ClientError.Database.DatabaseUnavailable',
  'Neo.TransientError.Cluster.NotALeader', 'Neo.ClientError.Cluster.NotALeader',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
]);
// "Connection acquisition timed out" stays in: a server that accepts TCP but never answers Bolt
// surfaces only as that error, and at startup it must be waited out, not exited on. The cost is that a
// truly exhausted pool also reads as an outage: the API sheds load with 503 until a probe succeeds.
const UNAVAILABLE_TEXT = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|Connection acquisition timed out|Failed to connect to server|Could not perform discovery|No routing servers available|Connection was closed by server|Pool is closed/i;

/**
 * True when an error means the database could not be reached. Authentication
 * failures, constraint violations and syntax errors are not: retrying those
 * would hide a real fault.
 */
export function isDatabaseUnavailable(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false;
  const e = error as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.code === 'string') {
    if (UNAVAILABLE_CODES.has(e.code)) return true;
    // Any other server-assigned code is a definite answer from a reachable database.
    if (e.code.startsWith('Neo.')) return false;
  }
  if (typeof e.message === 'string' && UNAVAILABLE_TEXT.test(e.message)) return true;
  if (Array.isArray(e.errors) && e.errors.some(inner => isDatabaseUnavailable(inner, depth + 1))) return true;
  return isDatabaseUnavailable(e.cause, depth + 1);
}

export interface DatabaseStatus {
  /** Reachable as far as the last probe or query knows. */
  available: boolean;
  /** Startup schema and workers have completed once. */
  initialized: boolean;
  /** When the current available/unavailable state began. */
  since: string;
  consecutiveFailures: number;
}

const state = { available: true, initialized: false, since: new Date().toISOString(), consecutiveFailures: 0 };
const log = (line: string) => console.warn(`[database] ${line}`);

export function getDatabaseStatus(): DatabaseStatus { return { ...state }; }
export function markDatabaseInitialized(): void { state.initialized = true; }

/** Record that the database answered. Logs only on the change. */
export function noteDatabaseAvailable(): void {
  state.consecutiveFailures = 0;
  if (state.available) return;
  const downForMs = Date.now() - Date.parse(state.since);
  state.available = true; state.since = new Date().toISOString();
  log(`available again after ${Math.round(downForMs / 1000)}s`);
}

/**
 * Record an error from any database call. Returns whether it was an outage.
 * Logs the first failure of an outage only, by error code, never the query.
 */
export function noteDatabaseError(error: unknown): boolean {
  if (!isDatabaseUnavailable(error)) return false;
  const code = (error as { code?: unknown })?.code;
  markDatabaseUnavailable(typeof code === 'string' && UNAVAILABLE_CODES.has(code) ? code : 'connection error');
  return true;
}

function markDatabaseUnavailable(reason: string): void {
  state.consecutiveFailures += 1;
  if (!state.available) return;
  state.available = false;
  state.since = new Date().toISOString();
  log(`unavailable (${reason}); answering 503 and retrying`);
}

/** Test seam: put the state back to "fresh process". */
export function resetDatabaseStatusForTests(): void {
  state.available = true; state.initialized = false; state.since = new Date().toISOString(); state.consecutiveFailures = 0;
}

export const DATABASE_UNAVAILABLE_BODY = { error: 'OpenChat is temporarily unavailable. Please try again in a moment.', code: 'database_unavailable' } as const;
export const RETRY_AFTER_SECONDS = 5;

/** 503 for API calls while the database is away or startup has not finished, instead of a slow failure each. */
export function requireDatabase(_req: Request, res: Response, next: NextFunction): void {
  if (state.available && state.initialized) { next(); return; }
  res.set('Retry-After', String(RETRY_AFTER_SECONDS)).set('Cache-Control', 'no-store').status(503).json(DATABASE_UNAVAILABLE_BODY);
}

/** Last-resort error middleware: a database outage that surfaced as a thrown error is a 503, not a 500. */
export function databaseUnavailableErrorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (!(error instanceof Neo4jError) || !noteDatabaseError(error) || res.headersSent) { next(error); return; }
  res.set('Retry-After', String(RETRY_AFTER_SECONDS)).set('Cache-Control', 'no-store').status(503).json(DATABASE_UNAVAILABLE_BODY);
}

/** 1s, 2s, 4s … capped, so a long outage is probed gently and a short one is noticed quickly. */
export function backoffMs(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempt, 0), 16));
}

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); });

/**
 * Run a startup step until it succeeds, waiting with backoff while the
 * database is unavailable. Any other error is thrown at once: it is a fault
 * to fix, not something to wait out.
 */
export async function retryWhileUnavailable<T>(
  step: () => Promise<T>,
  options: { wait?: (ms: number) => Promise<void>; stopped?: () => boolean; baseMs?: number; maxMs?: number } = {},
): Promise<T> {
  const wait = options.wait ?? sleep;
  for (let attempt = 0; ; attempt++) {
    if (options.stopped?.()) throw new Error('Database initialization stopped');
    try {
      const value = await step();
      noteDatabaseAvailable();
      return value;
    } catch (error) {
      if (!noteDatabaseError(error) || options.stopped?.()) throw error;
      await wait(backoffMs(attempt, options.baseMs, options.maxMs));
    }
  }
}

/**
 * Probe the database on a timer so an outage and a recovery are both noticed
 * without a request having to fail first. `probe` rejects when unreachable.
 */
export function startDatabaseMonitor(probe: () => Promise<unknown>, options: { upMs?: number; maxMs?: number } = {}): () => void {
  const upMs = options.upMs ?? 3000, maxMs = options.maxMs ?? 15_000;
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (stopped) return;
    // While down, back off from the up-interval to the cap; while up, a steady light probe.
    const delay = state.available ? upMs : Math.min(maxMs, backoffMs(Math.max(state.consecutiveFailures - 1, 0), upMs, maxMs));
    timer = setTimeout(() => { void tick(); }, delay);
    timer.unref?.();
  };
  const tick = async () => {
    try { await probe(); noteDatabaseAvailable(); }
    catch (error) {
      if (!noteDatabaseError(error)) markDatabaseUnavailable('readiness probe failed');
    }
    finally { schedule(); }
  };
  schedule();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
