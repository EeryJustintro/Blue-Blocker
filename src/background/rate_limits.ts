// Rate limits for the two things this extension does on its own: blocking/muting accounts and
// fetching the replies under tweets. They are tracked here, in the background, rather than in each
// tab, because every open x.com tab shares the same budget. Everything runs through one promise
// chain so two tabs asking at once can't both read the same count and both get a slot.
//
// Limits of 0 (or less) mean "no limit". Actions are still logged then, so turning a limit on
// later takes into account what already happened.

import { api } from '../constants';

export type RateLimitRequest =
	| { op: 'check_block' }
	| { op: 'record_block' }
	| { op: 'reserve_fetch'; tweetId: string }
	| { op: 'mark_fetched'; tweetId: string }
	| { op: 'pause_fetch'; ms: number; reason: string };

export interface RateLimitResult {
	allowed: boolean;
	// why it wasn't allowed: 'cap' | 'paused' | 'spacing' | 'duplicate'
	reason?: string;
	// how long until trying again could succeed
	retryAfterMs?: number;
	// how many actions are in the window, and the limit that applies (0 = none)
	used?: number;
	cap?: number;
}

const Hour = 60 * 60e3;
const Day = 24 * Hour;
const LogKey = 'RateLimitLog';
const FetchedKey = 'FetchedReplyTweets';
const FetchStateKey = 'ReplyFetchState';
const MaxLogEntries = 5000;
const MaxRememberedTweets = 500;

// base gap between two reply fetches. the block interval's randomness setting varies it.
export const FetchBaseSpacingMs = 8000;
const MinSpacingMs = 1000;

interface ActionLog {
	block: number[];
	fetch: number[];
}

interface FetchState {
	// when the next fetch may happen, and until when everything is paused (e.g. after errors)
	nextAt: number;
	pausedUntil: number;
}

let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
	const run = chain.then(fn, fn);
	chain = run.catch(() => undefined);
	return run;
}

async function readLog(now: number): Promise<ActionLog> {
	const items = await api.storage.local.get({ [LogKey]: { block: [], fetch: [] } });
	const log = items[LogKey] as ActionLog;
	// nothing older than a day matters for either limit
	return {
		block: (log.block ?? []).filter(t => t > now - Day),
		fetch: (log.fetch ?? []).filter(t => t > now - Day),
	};
}

function writeLog(log: ActionLog) {
	return api.storage.local.set({
		[LogKey]: {
			block: log.block.slice(-MaxLogEntries),
			fetch: log.fetch.slice(-MaxLogEntries),
		},
	});
}

// when the oldest action in `times` leaves a window of `windowMs`, freeing a slot
function freesUpIn(times: number[], windowMs: number, now: number): number {
	const oldest = Math.min(...times);
	return Math.max(oldest + windowMs - now, 1000);
}

async function checkBlock(now: number): Promise<RateLimitResult> {
	const { dailyBlockCap } = await api.storage.sync.get({ dailyBlockCap: 0 });
	const cap = Math.max(0, Math.floor(Number(dailyBlockCap) || 0));
	const log = await readLog(now);
	if (cap > 0 && log.block.length >= cap) {
		return {
			allowed: false,
			reason: 'cap',
			retryAfterMs: freesUpIn(log.block, Day, now),
			used: log.block.length,
			cap,
		};
	}
	return { allowed: true, used: log.block.length, cap };
}

async function recordBlock(now: number): Promise<RateLimitResult> {
	const log = await readLog(now);
	log.block.push(now);
	await writeLog(log);
	return { allowed: true, used: log.block.length };
}

// a random gap, varied by the same randomness setting as the block interval
async function nextSpacing(): Promise<number> {
	const { blockIntervalRandomness } = await api.storage.sync.get({ blockIntervalRandomness: 30 });
	const r = Math.min(Math.max(Number(blockIntervalRandomness) || 0, 0), 100) / 100;
	const spacing = FetchBaseSpacingMs * (1 + (Math.random() * 2 - 1) * r);
	return Math.max(spacing, MinSpacingMs);
}

async function reserveFetch(now: number, tweetId: string): Promise<RateLimitResult> {
	const items = await api.storage.local.get({
		[FetchStateKey]: { nextAt: 0, pausedUntil: 0 },
		[FetchedKey]: [],
	});
	const state = items[FetchStateKey] as FetchState;
	const fetched = items[FetchedKey] as string[];

	// a thread only ever needs to be fetched once
	if (fetched.includes(tweetId)) {
		return { allowed: false, reason: 'duplicate' };
	}
	if (state.pausedUntil > now) {
		return { allowed: false, reason: 'paused', retryAfterMs: state.pausedUntil - now };
	}
	if (state.nextAt > now) {
		return { allowed: false, reason: 'spacing', retryAfterMs: state.nextAt - now };
	}

	const { hourlyFetchCap } = await api.storage.sync.get({ hourlyFetchCap: 30 });
	const cap = Math.max(0, Math.floor(Number(hourlyFetchCap) || 0));
	const log = await readLog(now);
	const inLastHour = log.fetch.filter(t => t > now - Hour);
	if (cap > 0 && inLastHour.length >= cap) {
		return {
			allowed: false,
			reason: 'cap',
			retryAfterMs: freesUpIn(inLastHour, Hour, now),
			used: inLastHour.length,
			cap,
		};
	}

	log.fetch.push(now);
	fetched.push(tweetId);
	await Promise.all([
		writeLog(log),
		api.storage.local.set({
			[FetchedKey]: fetched.slice(-MaxRememberedTweets),
			[FetchStateKey]: { ...state, nextAt: now + (await nextSpacing()) },
		}),
	]);
	return { allowed: true, used: inLastHour.length + 1, cap };
}

// a thread the user opened themselves: x.com already loaded its first page, so it needs no fetch
async function markFetched(tweetId: string): Promise<RateLimitResult> {
	const items = await api.storage.local.get({ [FetchedKey]: [] });
	const fetched = items[FetchedKey] as string[];
	if (!fetched.includes(tweetId)) {
		fetched.push(tweetId);
		await api.storage.local.set({ [FetchedKey]: fetched.slice(-MaxRememberedTweets) });
	}
	return { allowed: true };
}

async function pauseFetch(now: number, ms: number): Promise<RateLimitResult> {
	const items = await api.storage.local.get({ [FetchStateKey]: { nextAt: 0, pausedUntil: 0 } });
	const state = items[FetchStateKey] as FetchState;
	await api.storage.local.set({
		[FetchStateKey]: { ...state, pausedUntil: Math.max(state.pausedUntil, now + ms) },
	});
	return { allowed: false, reason: 'paused', retryAfterMs: ms };
}

export function HandleRateLimit(request: RateLimitRequest): Promise<RateLimitResult> {
	return serialize(async () => {
		const now = Date.now();
		switch (request?.op) {
			case 'check_block':
				return checkBlock(now);
			case 'record_block':
				return recordBlock(now);
			case 'reserve_fetch':
				return reserveFetch(now, String(request.tweetId));
			case 'mark_fetched':
				return markFetched(String(request.tweetId));
			case 'pause_fetch':
				return pauseFetch(now, Math.max(0, Number(request.ms) || 0));
			default:
				throw new Error('unknown rate limit operation');
		}
	});
}
