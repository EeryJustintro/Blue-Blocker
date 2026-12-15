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
const MaxPending = 30;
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

// what the parser found in a page we fetched: how many replies/quotes it checked, and where the
// next page starts. `limit` is the number to reach in total (0 = the first page is all we want)
export interface FetchedInfo {
	checked: number;
	cursor?: string;
	limit: number;
}
// remaining: on a follow-up page, how many more are still wanted
export type ReplyResponseHandler = (
	body: any,
	kind: FetchKind,
	remaining?: number,
) => Promise<FetchedInfo | void> | FetchedInfo | void;

// a thread is never followed past this many pages in total, however high the limit is set
const MaxPages = 4;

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
}
const pending: PendingFetch[] = [];
const seen = new Set<string>();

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
	api.storage.local.set({ [TemplateKeys[kind]]: url }).catch(() => undefined);
}

export function EnqueueReplyFetch(
	tweetId: string | undefined,
	kind: FetchKind = 'replies',
	next: { cursor?: string; remaining?: number; page?: number } = {},
) {
	if (!tweetId || !/^\d+$/.test(tweetId)) return;
	const page = next.page ?? 1;
	if (page > MaxPages) return;
	const key = `${kind}:${tweetId}${page > 1 ? ':' + page : ''}`;
	if (seen.has(key) || pending.length >= MaxPending) return;
	seen.add(key);
	if (seen.size > 2000) seen.clear();
	pending.push({ kind, id: tweetId, cursor: next.cursor, remaining: next.remaining, page });
	void pump();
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
		while (pending.length > 0) {
			const job = pending[0];
			const { kind, id } = job;
			// replies keep the plain tweet id so threads remembered by older versions still count.
			// later pages get their own key, so they are not mistaken for the first page
			const grant = await RateLimit({
				op: 'reserve_fetch',
				tweetId: (kind === 'replies' ? id : `q:${id}`) + (job.page > 1 ? `#${job.page}` : ''),
			});
			if (!grant.allowed) {
				if (grant.reason === 'duplicate') {
					pending.shift();
					continue;
				}
				if (grant.reason === 'cap' || grant.reason === 'paused') {
					// nothing more can happen for a while, and the queue is only a convenience
					console.debug(logstr, `reply fetch ${grant.reason}, dropping ${pending.length} queued`);
					pending.length = 0;
					return;
				}
				// spacing: wait out the gap
				await new Promise(r => setTimeout(r, (grant.retryAfterMs ?? 1000) + 250));
				continue;
			}
			pending.shift();
			await fetchPage(job);
			if (failures >= MaxConsecutiveFailures) {
				pending.length = 0;
				return;
			}
		}
	} catch (error) {
		console.error(logstr, 'reply fetcher stopped', error);
		pending.length = 0;
	} finally {
		pumping = false;
	}
}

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
		`fetching ${job.page > 1 ? 'page ' + job.page : 'first page'} of ${kind} for tweet ${tweetId}`,
	);
	try {
		const response = await fetch(url, { method: 'GET', headers, credentials: 'include' });
		if (!response.ok) {
			failures++;
			const pause = response.status === 429 ? RateLimitPauseMs : ErrorPauseMs;
			console.warn(logstr, `reply fetch got HTTP ${response.status}; pausing for ${pause / 60e3}m`);
			await RateLimit({ op: 'pause_fetch', ms: pause, reason: `http ${response.status}` });
			return;
		}
		const body = await response.json();
		if (body?.errors || body?.error) {
			failures++;
			console.warn(logstr, 'reply fetch returned errors; pausing', body.errors ?? body.error);
			await RateLimit({ op: 'pause_fetch', ms: ErrorPauseMs, reason: 'api errors' });
			return;
		}
		failures = 0;
		const info = await handler?.(body, kind, job.remaining);
		// the limit is more than this page held: ask for the next one, up to the page maximum
		if (info && info.limit > 0 && info.checked > 0 && info.checked < info.limit && info.cursor) {
			EnqueueReplyFetch(tweetId, kind, {
				cursor: info.cursor,
				remaining: info.limit - info.checked,
				page: job.page + 1,
			});
		}
	} catch (error) {
		failures++;
		console.error(logstr, 'reply fetch failed', error);
		await RateLimit({ op: 'pause_fetch', ms: ErrorPauseMs, reason: 'network error' });
	}
}
