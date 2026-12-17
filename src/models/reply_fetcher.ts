// Optional feature: fetch the first page of replies under tweets written by blue checkmark accounts
// and run the normal checks on whoever replied.
//
// Safeguards, all deliberate:
//  - off unless `fetchReplies` is on
//  - the request is a copy of one x.com made itself (TweetDetail), so it looks like normal traffic;
//    nothing is fetched until the user has opened a thread and given us one to copy
//  - one fetch per thread ever (remembered in the background), first page only (no cursor)
//  - an hourly cap and a randomized gap between fetches, both enforced in the background so every
//    tab shares them (see background/rate_limits.ts)
//  - replies are parsed as TweetDetail, which never queues further fetches, so it can't cascade
//  - any error response pauses fetching for a while

import { api, logstr } from '../constants';
import { RateLimit } from '../utilities';

// two kinds of fetch, each copying a request x.com made itself:
//  replies: the first page of a tweet's thread (TweetDetail)
//  quotes:  the first page of tweets quoting it (SearchTimeline for quoted_tweet_id:<id>, which is
//           what x.com's own "Quotes" view uses)
export type FetchKind = 'replies' | 'quotes';
const TemplateKeys: { [k in FetchKind]: string } = {
	replies: 'TweetDetailTemplate',
	quotes: 'SearchTimelineTemplate',
};
// how many fetches may wait at once (the fetchQueueLimit setting, 0 = no limit). each call that
// carries the setting updates it, follow-up pages reuse the last one seen
let maxPending = 30;
const AllowedHeaders = new Set([
	'authorization',
	'x-csrf-token',
	'x-twitter-auth-type',
	'x-twitter-active-user',
	'x-twitter-client-language',
	'content-type',
]);
const ErrorPauseMs = 15 * 60e3;
const RateLimitPauseMs = 60 * 60e3;
// stop for the session after this many failures in a row
const MaxConsecutiveFailures = 3;

// does the page fetched leave anything to ask for? a limit of 0 means no limit, so only the page
// maximum (and the page itself, see `stop`) ends the paging then
function wantsMore(info: FetchedInfo): boolean {
	return !info.stop && info.checked > 0 && (info.limit === 0 || info.checked < info.limit);
}

// what the parser found in a page we fetched: how many replies/quotes it checked, and where the
// next page starts. `limit` is the number to reach in total (0 = the first page is all we want)
export interface FetchedInfo {
	checked: number;
	cursor?: string;
	limit: number;
	// the most pages to fetch for one tweet, counting the first (the settings)
	maxPages: number;
	// set when the page itself says the pages after it aren't worth fetching, and why
	stop?: string;
}
// remaining: on a follow-up page, how many more are still wanted
export type ReplyResponseHandler = (
	body: any,
	kind: FetchKind,
	remaining?: number,
) => Promise<FetchedInfo | void> | FetchedInfo | void;


let handler: ReplyResponseHandler | null = null;
let pumping = false;
let failures = 0;
const lastTemplateWrite: { [k in FetchKind]: number } = { replies: 0, quotes: 0 };
interface PendingFetch {
	kind: FetchKind;
	id: string;
	// follow-up pages: where to start and how many more are wanted
	cursor?: string;
	remaining?: number;
	page: number;
	// whose tweet it is and why it was picked, for the log only
	who?: string;
	note?: string;
}

// "replies of Name (@handle)'s tweet 123 (quoted by ...) page 2", the way the log names a fetch
function describe(job: { kind: FetchKind; id: string; page: number; who?: string; note?: string }) {
	return `${job.kind === 'quotes' ? 'quote tweets' : 'replies'} of ${
		job.who ? job.who + "'s " : ''
	}tweet ${job.id}${job.note ? ` (${job.note})` : ''}${job.page > 1 ? `, page ${job.page}` : ''}`;
}
const seen = new Set<string>();

// The waiting list is kept in storage, so it survives a reload and is shared by every x.com tab.
// Whichever tab holds the runner lock fetches; the others wait for it to be free (so if that tab
// is closed, another takes over). Entries older than an hour are dropped: the tweet has moved on.
const QueueKey = 'ReplyFetchQueue';
const QueueMaxAgeMs = 60 * 60e3;
const QueueLockName = 'blue-blocker-fetch-queue';
const RunnerLockName = 'blue-blocker-fetch-runner';
interface StoredFetch extends PendingFetch {
	at: number;
}
let queueSize = 0;
let running = false;

const jobKey = (j: { kind: FetchKind; id: string; page: number }) =>
	`${j.kind}:${j.id}${j.page > 1 ? ':' + j.page : ''}`;

// without the Web Locks API, calls at least take turns inside this tab
const chains = new Map<string, Promise<unknown>>();
function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
	const locks = (globalThis as any).navigator?.locks;
	if (locks) return locks.request(name, fn);
	const run = (chains.get(name) ?? Promise.resolve()).then(fn, fn);
	chains.set(name, run.catch(() => undefined));
	return run;
}

// read, change and write the stored list as one step, even across tabs
function mutateQueue<T>(fn: (jobs: StoredFetch[]) => T | Promise<T>): Promise<T> {
	return withLock(QueueLockName, async () => {
		const items = await api.storage.local.get({ [QueueKey]: [] });
		const now = Date.now();
		const jobs = (items[QueueKey] as StoredFetch[]).filter(j => now - j.at < QueueMaxAgeMs);
		const result = await fn(jobs);
		await api.storage.local.set({ [QueueKey]: jobs });
		queueSize = jobs.length;
		return result;
	});
}

// forget every waiting fetch
export function ClearFetchQueue(): Promise<number> {
	return mutateQueue(jobs => {
		const n = jobs.length;
		jobs.length = 0;
		return n;
	});
}

// the parser lives in a module that imports this one, so it registers itself instead of being imported
export function RegisterReplyHandler(h: ReplyResponseHandler) {
	handler = h;
}

// remember the shape of a request x.com made. only the url is kept, never its cookies
export function CaptureTemplate(kind: FetchKind, url: string) {
	// a search made with POST has nothing to copy, the query lives in the url for GET only
	if (!url.includes('variables=')) return;
	const now = Date.now();
	if (now - lastTemplateWrite[kind] < 60e3) return;
	lastTemplateWrite[kind] = now;
	console.log(
		logstr,
		kind === 'replies'
			? 'saved a thread request from x.com to copy for reply fetches'
			: 'saved a search request from x.com to copy for quote tweet fetches',
	);
	api.storage.local.set({ [TemplateKeys[kind]]: url }).catch(() => undefined);
}

export function EnqueueReplyFetch(
	tweetId: string | undefined,
	kind: FetchKind = 'replies',
	next: {
		cursor?: string;
		remaining?: number;
		page?: number;
		who?: string;
		note?: string;
		queueLimit?: number;
	} = {},
) {
	if (!tweetId || !/^\d+$/.test(tweetId)) return;
	const page = next.page ?? 1;
	const key = `${kind}:${tweetId}${page > 1 ? ':' + page : ''}`;
	if (seen.has(key)) {
		console.debug(
			logstr,
			`already queued this session, not queueing ${describe({ kind, id: tweetId, page, ...next })}`,
		);
		return;
	}
	if (next.queueLimit !== undefined) {
		maxPending = Math.max(0, Math.floor(Number(next.queueLimit) || 0));
	}
	seen.add(key);
	if (seen.size > 2000) seen.clear();
	const job: StoredFetch = {
		kind,
		id: tweetId,
		cursor: next.cursor,
		remaining: next.remaining,
		page,
		who: next.who,
		note: next.note,
		at: Date.now(),
	};
	void mutateQueue(jobs => {
		if (jobs.some(j => jobKey(j) === key)) {
			console.debug(logstr, `already waiting in the fetch queue: ${describe(job)}`);
			return false;
		}
		if (maxPending > 0 && jobs.length >= maxPending) {
			console.log(logstr, `fetch queue is full (${maxPending}), not queueing ${describe(job)}`);
			return false;
		}
		jobs.push(job);
		console.log(logstr, `queued a fetch of ${describe(job)} (${jobs.length} waiting)`);
		return true;
	})
		.then(added => {
			if (added) void pump();
		})
		.catch(error => console.error(logstr, 'could not queue fetch', error));
}

// true while fetches are running or waiting their turn
export function FetchesBusy(): boolean {
	return running || queueSize > 0;
}

// the user opened this thread, so x.com loaded its first page and the extension checked it.
// remember that, so the first page isn't fetched again from a timeline later
export async function MarkThreadFetched(tweetId: string) {
	seen.add(`replies:${tweetId}`);
	await RateLimit({ op: 'mark_fetched', tweetId });
}

function csrfFromCookie(): string | null {
	const match = /(?:^|;\s*)ct0=([^;]+)/.exec(document.cookie);
	return match ? match[1] : null;
}

// build a request for the first page (or the page at `cursor`) of `tweetId` out of the url x.com used for some other thread
export function BuildDetailUrl(
	template: string,
	tweetId: string,
	cursor?: string,
): string | null {
	let url: URL;
	try {
		url = new URL(template, 'https://x.com');
	} catch {
		return null;
	}
	if (!/\/TweetDetail$/.test(url.pathname)) return null;
	let variables: any;
	try {
		variables = JSON.parse(url.searchParams.get('variables') ?? '');
	} catch {
		return null;
	}
	variables.focalTweetId = tweetId;
	if (cursor) {
		variables.cursor = cursor;
	} else {
		delete variables.cursor;
	}
	url.searchParams.set('variables', JSON.stringify(variables));
	return url.toString();
}

// the same for a quotes list: x.com's search for tweets quoting `tweetId`, first page
export function BuildQuotesUrl(
	template: string,
	tweetId: string,
	cursor?: string,
): string | null {
	let url: URL;
	try {
		url = new URL(template, 'https://x.com');
	} catch {
		return null;
	}
	if (!/\/SearchTimeline$/.test(url.pathname)) return null;
	let variables: any;
	try {
		variables = JSON.parse(url.searchParams.get('variables') ?? '');
	} catch {
		return null;
	}
	variables.rawQuery = `quoted_tweet_id:${tweetId}`;
	variables.product = 'Top';
	if (cursor) {
		variables.cursor = cursor;
	} else {
		delete variables.cursor;
	}
	url.searchParams.set('variables', JSON.stringify(variables));
	return url.toString();
}

async function pump() {
	if (pumping) return;
	pumping = true;
	try {
		// one tab at a time runs the queue. the others wait here for their turn
		await withLock(RunnerLockName, async () => {
			running = true;
			try {
				await runQueue();
			} finally {
				running = false;
			}
		});
	} catch (error) {
		console.error(logstr, 'reply fetcher stopped', error);
	} finally {
		pumping = false;
	}
}

async function runQueue() {
	for (;;) {
		const job = (await mutateQueue(jobs => jobs[0])) as StoredFetch | undefined;
		if (!job) return;
		const drop = (all = false) =>
			mutateQueue(jobs => {
				if (all) jobs.length = 0;
				else {
					const i = jobs.findIndex(j => jobKey(j) === jobKey(job));
					if (i >= 0) jobs.splice(i, 1);
				}
			});
		// replies keep the plain tweet id so threads remembered by older versions still count.
		// later pages get their own key, so they are not mistaken for the first page
		const grant = await RateLimit({
			op: 'reserve_fetch',
			tweetId: (job.kind === 'replies' ? job.id : `q:${job.id}`) + (job.page > 1 ? `#${job.page}` : ''),
		});
		if (!grant.allowed) {
			if (grant.reason === 'duplicate') {
				console.log(logstr, `already fetched before, skipping ${describe(job)}`);
				await drop();
				continue;
			}
			if (grant.reason === 'cap' || grant.reason === 'paused') {
				// nothing more can happen for a while, and the queue is only a convenience
				console.log(
					logstr,
					grant.reason === 'cap'
						? `hourly fetch cap reached (${grant.used}/${grant.cap}), dropping ${queueSize} queued fetches. next slot in ${Math.ceil((grant.retryAfterMs ?? 0) / 60e3)}m`
						: `fetching is paused for another ${Math.ceil((grant.retryAfterMs ?? 0) / 60e3)}m, dropping ${queueSize} queued fetches`,
				);
				await drop(true);
				return;
			}
			// spacing: wait out the gap
			console.log(
				logstr,
				`waiting ${((grant.retryAfterMs ?? 1000) / 1000).toFixed(1)}s (spacing between fetches) before fetching ${describe(job)}`,
			);
			await new Promise(r => setTimeout(r, (grant.retryAfterMs ?? 1000) + 250));
			continue;
		}
		await drop();
		console.log(
			logstr,
			`fetch slot granted for ${describe(job)}: ${grant.used}${grant.cap ? '/' + grant.cap : ''} this hour${grant.cap ? '' : ' (no limit)'}`,
		);
		await fetchPage(job);
		if (failures >= MaxConsecutiveFailures) {
			await drop(true);
			return;
		}
	}
}

// pick the list back up after a reload, and when another tab adds to it
api.storage.local.onChanged.addListener(changes => {
	if (changes[QueueKey]) {
		queueSize = (changes[QueueKey].newValue as unknown[] | undefined)?.length ?? 0;
		if (queueSize > 0) void pump();
	}
});
// a little late, so the response handler is registered by then
setTimeout(() => {
	mutateQueue(jobs => jobs.length)
		.then(n => {
			if (n > 0) {
				console.log(logstr, `fetch queue: resuming ${n} saved fetch${n === 1 ? '' : 'es'}`);
				void pump();
			}
		})
		.catch(() => undefined);
}, 3000);

async function fetchPage(job: PendingFetch) {
	const { kind, id: tweetId } = job;
	const stored = await api.storage.local.get({ [TemplateKeys[kind]]: null, headers: {} });
	const template = stored[TemplateKeys[kind]] as string | null;
	if (!template) {
		console.debug(
			logstr,
			kind === 'replies'
				? 'reply fetch skipped: open a thread once so there is a request to copy'
				: 'quote fetch skipped: run a search once so there is a request to copy',
		);
		return;
	}
	const url = (kind === 'replies' ? BuildDetailUrl : BuildQuotesUrl)(template, tweetId, job.cursor);
	if (!url) {
		console.error(logstr, `${kind} fetch skipped: stored template is not usable`);
		return;
	}
	const headers: { [k: string]: string } = {};
	for (const [k, v] of Object.entries(stored.headers as { [k: string]: string })) {
		if (AllowedHeaders.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
	}
	const csrf = csrfFromCookie();
	if (csrf) headers['x-csrf-token'] = csrf;

	console.log(
		logstr,
		`fetching ${job.page > 1 ? 'a further page' : 'the first page'} of ${describe(job)}`,
	);
	try {
		const response = await fetch(url, { method: 'GET', headers, credentials: 'include' });
		if (!response.ok) {
			failures++;
			const pause = response.status === 429 ? RateLimitPauseMs : ErrorPauseMs;
			console.warn(
				logstr,
				`fetch of ${describe(job)} got HTTP ${response.status}; pausing all fetches for ${pause / 60e3}m (${failures} failure${failures === 1 ? '' : 's'} in a row)`,
			);
			await RateLimit({ op: 'pause_fetch', ms: pause, reason: `http ${response.status}` });
			return;
		}
		console.log(logstr, `HTTP ${response.status} for ${describe(job)}`);
		const body = await response.json();
		if (body?.errors || body?.error) {
			failures++;
			console.warn(logstr, 'reply fetch returned errors; pausing', body.errors ?? body.error);
			await RateLimit({ op: 'pause_fetch', ms: ErrorPauseMs, reason: 'api errors' });
			return;
		}
		failures = 0;
		const info = await handler?.(body, kind, job.remaining);
		if (info) {
			console.log(
				logstr,
				`${describe(job)}: ${info.checked} checked${
					info.limit > 0 ? ` of a wanted ${info.limit}` : ''
				}, ${info.cursor ? 'next page available' : 'no next page'}${
					wantsMore(info) && info.cursor
						? job.page >= info.maxPages
							? `, but the maximum of ${info.maxPages} page${
									info.maxPages === 1 ? '' : 's'
							  } is reached`
							: ', requesting the next page'
						: ''
				}`,
			);
		}
		// the limit is more than this page held: ask for the next one, up to the page maximum
		if (info?.stop) {
			console.log(logstr, `not fetching further pages of ${describe(job)}: ${info.stop}`);
		}
		if (
			info &&
			wantsMore(info) &&
			info.cursor &&
			// a page that hands back the cursor it was asked for would be followed forever
			info.cursor !== job.cursor &&
			job.page < info.maxPages
		) {
			EnqueueReplyFetch(tweetId, kind, {
				cursor: info.cursor,
				remaining: info.limit > 0 ? info.limit - info.checked : undefined,
				page: job.page + 1,
				who: job.who,
				note: job.note,
			});
		}
	} catch (error) {
		failures++;
		console.error(logstr, 'reply fetch failed', error);
		await RateLimit({ op: 'pause_fetch', ms: ErrorPauseMs, reason: 'network error' });
	}
}
