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

const TemplateKey = 'TweetDetailTemplate';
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

export type ReplyResponseHandler = (body: any) => void;

let handler: ReplyResponseHandler | null = null;
let pumping = false;
let failures = 0;
let lastTemplateWrite = 0;
const pending: string[] = [];
const seen = new Set<string>();

// the parser lives in a module that imports this one, so it registers itself instead of being imported
export function RegisterReplyHandler(h: ReplyResponseHandler) {
	handler = h;
}

// remember the shape of a TweetDetail request x.com made. only the url is kept, never its cookies
export function CaptureTweetDetailTemplate(url: string) {
	const now = Date.now();
	if (now - lastTemplateWrite < 60e3) return;
	lastTemplateWrite = now;
	api.storage.local.set({ [TemplateKey]: url }).catch(() => undefined);
}

export function EnqueueReplyFetch(tweetId: string | undefined) {
	if (!tweetId || !/^\d+$/.test(tweetId)) return;
	if (seen.has(tweetId) || pending.length >= MaxPending) return;
	seen.add(tweetId);
	if (seen.size > 2000) seen.clear();
	pending.push(tweetId);
	void pump();
}

function csrfFromCookie(): string | null {
	const match = /(?:^|;\s*)ct0=([^;]+)/.exec(document.cookie);
	return match ? match[1] : null;
}

// build a first page request for `tweetId` out of the url x.com used for some other thread
export function BuildDetailUrl(template: string, tweetId: string): string | null {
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
	delete variables.cursor;
	url.searchParams.set('variables', JSON.stringify(variables));
	return url.toString();
}

async function pump() {
	if (pumping) return;
	pumping = true;
	try {
		while (pending.length > 0) {
			const tweetId = pending[0];
			const grant = await RateLimit({ op: 'reserve_fetch', tweetId });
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
			await fetchReplies(tweetId);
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

async function fetchReplies(tweetId: string) {
	const stored = await api.storage.local.get({ [TemplateKey]: null, headers: {} });
	const template = stored[TemplateKey] as string | null;
	if (!template) {
		console.debug(logstr, 'reply fetch skipped: open a thread once so there is a request to copy');
		return;
	}
	const url = BuildDetailUrl(template, tweetId);
	if (!url) {
		console.error(logstr, 'reply fetch skipped: stored TweetDetail template is not usable');
		return;
	}
	const headers: { [k: string]: string } = {};
	for (const [k, v] of Object.entries(stored.headers as { [k: string]: string })) {
		if (AllowedHeaders.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
	}
	const csrf = csrfFromCookie();
	if (csrf) headers['x-csrf-token'] = csrf;

	console.log(logstr, `fetching first page of replies for tweet ${tweetId}`);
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
		handler?.(body);
	} catch (error) {
		failures++;
		console.error(logstr, 'reply fetch failed', error);
		await RateLimit({ op: 'pause_fetch', ms: ErrorPauseMs, reason: 'network error' });
	}
}
