/**
 * Surviving a Neo4j outage (openchat-neo4j-outage).
 *
 * The database is shared and is sometimes restarted. While it is away the
 * server must stay up: answer 503 instead of failing slowly, report itself
 * degraded, keep trying in the background and carry on by itself when the
 * database returns. It must never exit because the database did.
 *
 * This module holds the one piece of state for that ("is the database
 * reachable, as far as we know") and the helpers around it. It imports
 * nothing from the rest of the server so every layer can use it.
 */
import type { NextFunction, Request, Response } from 'express';

/** Driver and socket error codes that mean "not reachable right now", never "your query is wrong". */
const UNAVAILABLE_CODES = new Set([
  'ServiceUnavailable', 'SessionExpired',
  'Neo.TransientError.General.DatabaseUnavailable', 'Neo.ClientError.Database.DatabaseUnavailable',
  'Neo.TransientError.Cluster.NotALeader', 'Neo.ClientError.Cluster.NotALeader',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
]);
const UNAVAILABLE_TEXT = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|Connection acquisition timed out|Failed to connect to server|Could not perform discovery|No routing servers available|Connection was closed by server|Pool is closed/i;

/**
 * True when an error means the database could not be reached. Authentication
 * failures, constraint violations and syntax errors are not: retrying those
 * would hide a real fault.
 */
export function isDatabaseUnavailable(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false;
  const e = error as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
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
  state.consecutiveFailures += 1;
  if (state.available) {
    state.available = false; state.since = new Date().toISOString();
    const code = (error as { code?: unknown })?.code;
    log(`unavailable (${typeof code === 'string' ? code : 'connection error'}); answering 503 and retrying`);
  }
  return true;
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
  if (!noteDatabaseError(error) || res.headersSent) { next(error); return; }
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
    // An error that is not an outage (e.g. a rejected credential) still means the server answered.
    catch (error) { if (!noteDatabaseError(error)) noteDatabaseAvailable(); }
    finally { schedule(); }
  };
  schedule();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

/**
 * Process-level safety net. A promise nobody awaited that failed because the
 * database is away must not end the process (Node's default). Other unhandled
 * failures keep the default: they are bugs, and a clean restart is safer.
 */
export function installDatabaseOutageGuards(target: NodeJS.Process = process, exit: (code: number) => void = code => process.exit(code)): void {
  target.on('unhandledRejection', (reason: unknown) => {
    if (noteDatabaseError(reason)) { log('a background task failed while the database is unavailable; continuing'); return; }
    console.error('Unhandled promise rejection:', reason);
    exit(1);
  });
  target.on('uncaughtException', (error: unknown) => {
    if (noteDatabaseError(error)) { log('an operation failed while the database is unavailable; continuing'); return; }
    console.error('Uncaught exception:', error);
    exit(1);
  });
}
