import { api, logstr, EventKey, ErrorEvent } from '../constants';
import { BlockBlueVerified } from '../shared';
import { getScreenName, getUserName, isFollowing } from '../utilities';
import { findInstructions, normalizeInstructions, normalizeItem, normalizeUser } from './normalize';
import { EnqueueReplyFetch, MarkThreadFetched } from '../models/reply_fetcher';
import { indexUsers, resetStubStats, stubStats } from './user_cache';
// This file contains a bit of a special case for responses. many responses
// on twitter contain a shared type stored in an "instructions" key within
// the response body. since it doesn't match one specific request, it has
// its own file

// when parsing a timeline response body, these are the paths to navigate in the json to retrieve the "instructions" object
// the key to this object is the capture group from the request regex in inject.js
const InstructionsPaths: { [key: string]: string[][] } = {
	// x.com renamed data.home to data.home_timeline, keep both
	HomeLatestTimeline: [
		['data', 'home_timeline', 'home_timeline_urt', 'instructions'],
		['data', 'home', 'home_timeline_urt', 'instructions'],
	],
	HomeTimeline: [
		['data', 'home_timeline', 'home_timeline_urt', 'instructions'],
		['data', 'home', 'home_timeline_urt', 'instructions'],
	],
	SearchTimeline: [['data', 'search_by_raw_query', 'search_timeline', 'timeline', 'instructions']],
	Favoriters: [['data', 'favoriters_timeline', 'timeline', 'instructions']],
	Retweeters: [['data', 'retweeters_timeline', 'timeline', 'instructions']],
	UserTweets: [
		['data', 'user', 'result', 'timeline_v2', 'timeline', 'instructions'],
		['data', 'user', 'result', 'timeline', 'timeline', 'instructions']
	],
	Followers: [['data', 'user', 'result', 'timeline', 'timeline', 'instructions']],
	Following: [['data', 'user', 'result', 'timeline', 'timeline', 'instructions']],
	UserCreatorSubscriptions: [['data', 'user', 'result', 'timeline', 'timeline', 'instructions']],
	FollowersYouKnow: [['data', 'user', 'result', 'timeline', 'timeline', 'instructions']],
	BlueVerifiedFollowers: [['data', 'user', 'result', 'timeline', 'timeline', 'instructions']],
	TweetDetail: [['data', 'threaded_conversation_with_injections_v2', 'instructions']],
	ModeratedTimeline: [['data', 'tweet', 'result', 'timeline_response', 'timeline', 'instructions']],
	'search/adaptive.json': [['timeline', 'instructions']],
};
// this is the path to retrieve the user object from the individual tweet
const UserObjectPath: string[] = [
	'tweet_results',
	'result',
	'tweet',
	'core',
	'user_results',
	'result',
];
const IgnoreTweetTypes = new Set(['TimelineTimelineCursor', 'TimelineUser']);
const PromotedStrings = new Set(['suggest_promoted', 'Promoted', 'promoted']);

function handleUserObject(obj: any, config: CompiledConfig, from_blue: boolean) {
	let userObj = obj.user_results?.result;
	if (!userObj) {
		console.log(logstr, 'empty user result');
		return;
	}

	if (userObj.__typename === 'UserUnavailable') {
		console.log(logstr, 'user is unavailable', userObj);
		return;
	}

	if (userObj.__typename !== 'User') {
		console.error(logstr, 'could not parse user object', userObj);
		return;
	}

	if (from_blue) {
		obj.user_results.result.is_blue_verified = true;
	}

	BlockBlueVerified(obj.user_results.result, config);
}

export function ParseTimelineUser(obj: any, config: CompiledConfig, from_blue: boolean) {
	handleUserObject(obj, config, from_blue);
}

function handleTweetObject(obj: any, config: CompiledConfig, promoted: boolean) {
	let ptr = obj,
		uses_blue_feats = false;
	for (const key of UserObjectPath) {
		if (ptr.__typename == 'TweetTombstone') {
			// If we hit a deleted tweet, we bail
			return;
		}
		if (ptr.hasOwnProperty(key)) {
			ptr = ptr[key];
			if (
				ptr.__typename == 'Tweet' &&
				(ptr?.note_tweet?.is_expandable == true ||
					typeof ptr?.edit_control?.edit_tweet_ids?.initial_tweet_id == 'string')
			) {
				uses_blue_feats = true;
			}
		}
	}
	if (ptr.__typename !== 'User') {
		console.error(logstr, 'could not parse tweet', obj);
		return;
	}
	normalizeUser(ptr);
	ptr.promoted_tweet = promoted;
	ptr.is_blue_verified = ptr.is_blue_verified || uses_blue_feats;
	ptr.used_blue = uses_blue_feats;
	BlockBlueVerified(ptr as BlueBlockerUser, config);
}

// keys x.com has used for "the tweet this one quotes". nested_quoted_tweet_results appears on
// quote tweets of quote tweets, so the chain has to be followed rather than read one level deep.
const QuotedTweetKeys = ['quoted_status_result', 'quoted_tweet_results', 'nested_quoted_tweet_results'];
const MaxQuoteDepth = 5;

// returns every tweet quoted by `tweetResult`, however deep the chain goes
function collectQuotedTweets(tweetResult: any, depth = 0, found: any[] = []): any[] {
	if (depth >= MaxQuoteDepth) {
		return found;
	}
	// tweets with restricted visibility are wrapped: { __typename: 'TweetWithVisibilityResults', tweet }
	const tweet = tweetResult?.tweet ?? tweetResult;
	for (const key of QuotedTweetKeys) {
		const quoted = tweet?.[key]?.result;
		if (quoted && typeof quoted === 'object' && !found.includes(quoted)) {
			found.push(quoted);
			collectQuotedTweets(quoted, depth + 1, found);
		}
	}
	return found;
}

// timelines whose tweets may trigger a reply fetch. TweetDetail (the replies themselves) is
// deliberately not in here, so fetched replies can never queue more fetches.
const ReplyFetchEndpoints = new Set(['HomeTimeline', 'HomeLatestTimeline', 'SearchTimeline', 'UserTweets']);

interface BlueTweet {
	id: string;
	// "Name (@handle)", for the log
	who: string;
}

function isBlueAuthored(tweetResult: any): BlueTweet | undefined {
	const t = tweetResult?.tweet ?? tweetResult;
	if (!t || (t.__typename && t.__typename !== 'Tweet')) return undefined;
	const author = t?.core?.user_results?.result;
	if (author?.__typename !== 'User') return undefined;
	normalizeUser(author);
	if (!author.is_blue_verified || author.legacy?.is_suspended) return undefined;
	if (typeof t.rest_id !== 'string') return undefined;
	let who = `user ${author.rest_id}`;
	try {
		who = `${getUserName(author)} (@${getScreenName(author)})`;
	} catch {
		// the name is only for the log
	}
	return { id: t.rest_id, who };
}

// what the reply/quote fetch queueing did for the response being parsed, logged once per response
const fetchStats = { queued: 0, promoted: 0, retweetOrReply: 0, notBlue: 0 };
const resetFetchStats = () => {
	fetchStats.queued = fetchStats.promoted = fetchStats.retweetOrReply = fetchStats.notBlue = 0;
};

// queue reply fetches for blue checkmark authored tweets in this timeline item
function queueReplyFetches(tweet: any, config: CompiledConfig, promoted: boolean) {
	// "pause user collection" covers tweets seen directly, so it also stops new fetches
	if (config.suspendedBlockCollection) return;
	if (promoted) {
		fetchStats.promoted++;
		return;
	}
	const result = tweet?.itemContent?.tweet_results?.result;
	const inner = result?.tweet ?? result;
	// skip retweets and replies: the interesting thread is the original's
	if (inner?.legacy?.retweeted_status_result || inner?.legacy?.in_reply_to_status_id_str) {
		fetchStats.retweetOrReply++;
		return;
	}
	const own = isBlueAuthored(result);
	if (own) {
		enqueueFor(own, config, false);
	} else {
		fetchStats.notBlue++;
	}
	for (const quoted of collectQuotedTweets(result)) {
		const q = isBlueAuthored(quoted);
		if (q) enqueueFor(q, config, true, own ? `quoted by ${own.who}` : 'quoted in the timeline');
	}
}

// queue what the toggles ask for about one blue checkmark tweet. a tweet that is only quoted by
// the one being looked at needs "also for tweets they quote" on as well
function enqueueFor(tweet: BlueTweet, config: CompiledConfig, quoted: boolean, note?: string) {
	if (quoted && !config.fetchQuotedReplies) {
		console.debug(
			logstr,
			`not fetching for ${tweet.who}'s tweet ${tweet.id}: it is quoted and "also for tweets they quote" is off`,
		);
		return;
	}
	fetchStats.queued++;
	const next = { who: tweet.who, note, queueLimit: config.fetchQueueLimit };
	if (config.fetchReplies) EnqueueReplyFetch(tweet.id, 'replies', next);
	if (config.fetchQuoteTweets) EnqueueReplyFetch(tweet.id, 'quotes', next);
}

// a thread the user opened. x.com loads its first page and everything in it is checked as usual;
// this adds what the toggles ask for on top: more replies if the limit is higher than that page
// held, the people quoting the tweet, and the same for the tweet it quotes
function queueOpenedTweet(e: CustomEvent<BlueBlockerEvent>, entries: any[], config: CompiledConfig) {
	if (!config.fetchReplies && !config.fetchQuoteTweets) return;
	if (config.suspendedBlockCollection) return;
	const tag = 'opened tweet:';
	let variables: any;
	try {
		variables = JSON.parse(
			new URL(String(e.detail.url), 'https://x.com').searchParams.get('variables') ?? '',
		);
	} catch {
		return;
	}
	// a request with a cursor is the user scrolling an already opened thread, not opening one
	if (!variables?.focalTweetId) return;
	if (variables.cursor) {
		console.debug(logstr, tag, 'request has a cursor, the user is scrolling a thread. nothing to do');
		return;
	}
	const focalId = String(variables.focalTweetId);
	const focal = entries.find(en => entryIdOf(en) === `tweet-${focalId}`);
	const itemContent = focal?.content?.itemContent;
	if (!itemContent) {
		console.debug(logstr, tag, `tweet ${focalId} not found in the response`);
		return;
	}
	if (itemContent.promotedMetadata || itemContent.promoted_metadata) {
		console.debug(logstr, tag, `tweet ${focalId} is promoted, skipping`);
		return;
	}
	const result = itemContent.tweet_results?.result;

	const blue = isBlueAuthored(result);
	if (!blue) {
		console.debug(logstr, tag, `tweet ${focalId} is not by a blue checkmark account`);
	} else {
		const { id, who } = blue;
		const next = { who, note: 'opened by you', queueLimit: config.fetchQueueLimit };
		const limit = Math.max(0, Math.floor(Number(config.replyLimitPerTweet) || 0));
		const count = countReplies(entries);
		const cursor = nextCursorOf(entries);
		if (config.fetchReplies) {
			void MarkThreadFetched(id);
			const verified = countBlueInPage(entries, 'replies');
			let decision: string;
			if (config.replyMaxPages < 2) {
				decision = 'the page maximum is 1, no more pages';
			} else if (limit > 0 && count >= limit) {
				decision = `the page already has enough (limit ${limit}), no more pages`;
			} else if (count === 0) {
				decision = 'no replies on the page, no more pages';
			} else if (config.fetchDynamic && verified <= config.dynamicMinVerified) {
				decision = `only ${verified} by blue accounts (stop at ${config.dynamicMinVerified} or fewer), no more pages`;
			} else if (!cursor) {
				decision = 'there is no next page';
			} else {
				decision = `${limit > 0 ? `limit ${limit} not reached, ` : 'no limit, '}requesting page 2${
					limit > 0 ? ` for ${limit - count} more` : ''
				}`;
				EnqueueReplyFetch(id, 'replies', {
					cursor,
					remaining: limit > 0 ? limit - count : undefined,
					page: 2,
					...next,
				});
			}
			console.log(
				logstr,
				tag,
				`${who}'s tweet ${id}, ${count} replies on the page (${verified} by blue accounts): ${decision}`,
			);
		}
		if (config.fetchQuoteTweets) {
			console.log(logstr, tag, `${who}'s tweet ${id}: queueing its quote tweets`);
			EnqueueReplyFetch(id, 'quotes', next);
		}
	}
	for (const quoted of collectQuotedTweets(result)) {
		const q = isBlueAuthored(quoted);
		if (q) {
			console.log(logstr, tag, `it quotes ${q.who}'s tweet ${q.id}`);
			enqueueFor(q, config, true, `quoted by ${blue?.who ?? 'the tweet you opened'}`);
		}
	}
}

export function ParseTimelineTweet(tweet: any, config: CompiledConfig, fetchReplies = false) {
	// accept both the old (camelCase) and new (snake_case) timeline item shapes
	normalizeItem(tweet);
	if (IgnoreTweetTypes.has(tweet.itemContent.itemType)) {
		return;
	}

	let promoted: boolean = false;
	if (tweet?.itemContent?.promotedMetadata !== undefined) {
		promoted = true;
	} else if (PromotedStrings.has(tweet?.clientEventInfo?.component)) {
		promoted = true;
	} else if (
		PromotedStrings.has(tweet?.clientEventInfo?.details?.timelinesDetails?.injectionType)
	) {
		promoted = true;
	}

	try {
		if (fetchReplies && (config.fetchReplies || config.fetchQuoteTweets)) {
			queueReplyFetches(tweet, config, promoted);
		}
		const userResult =
			tweet?.itemContent?.tweet_results?.result?.core?.user_results?.result ||
			tweet?.itemContent?.tweet_results?.result?.tweet?.core?.user_results?.result;
		// x.com renamed quoted_status_result to quoted_tweet_results
		const quotedResult =
			tweet?.itemContent?.tweet_results?.result?.quoted_status_result?.result ||
			tweet?.itemContent?.tweet_results?.result?.quoted_tweet_results?.result;
		const following = isFollowing(userResult);
		if (
			config.skipFollowingQrts &&
			following &&
			(tweet?.itemContent?.tweet_results?.result?.legacy?.is_quote_status ||
				quotedResult ||
				tweet?.tweet_results?.result?.legacy?.retweeted_status_result)
		) {
			const skippedUser =
				tweet?.itemContent?.tweet_results?.result?.legacy?.retweeted_status_result?.result
					?.core?.user_results?.result || quotedResult?.core?.user_results?.result;
			const username = getUserName(skippedUser);
			const screenName = getScreenName(skippedUser);
			console.log(
				logstr,
				`skipping ${username} (@${screenName}) because they got retweeted by someone you follow`,
			);
		}
		// Handle retweets and quoted tweets (check the retweeted user, too)
		else if (quotedResult) {
			// check the author of every quoted tweet, including quotes of quotes
			for (const quoted of collectQuotedTweets(
				tweet?.itemContent?.tweet_results?.result,
			)) {
				// deleted / unavailable tweets have no author to check
				const quotedType = (quoted?.tweet ?? quoted)?.__typename;
				if (quotedType && quotedType !== 'Tweet') {
					continue;
				}
				handleTweetObject(quoted, config, promoted);
			}
		} else if (
			tweet?.itemContent?.tweet_results?.result?.legacy?.retweeted_status_result?.result
		) {
			handleTweetObject(
				tweet.itemContent.tweet_results.result.legacy.retweeted_status_result.result,
				config,
				promoted,
			);
		}
		// Promoted tweets / ads place the advertiser's user object in a separate
		// location that does not follow the normal tweet_results path, so handle
		// it explicitly to avoid missing these accounts (and the resulting errors).
		const advertiser = tweet?.itemContent?.promotedMetadata?.advertiser_results?.result;
		if (advertiser?.__typename === 'User') {
			handleUserObject({ user_results: { result: advertiser } }, config, false);
		}
		handleTweetObject(tweet.itemContent, config, promoted);
	} catch (e) {
		console.error(logstr, 'found unexpected tweet shape:', JSON.stringify(tweet), e);
		api.storage.local.set({
			[EventKey]: {
				type: ErrorEvent,
			},
		});
	}
}

// when `fetched` is given the response is one the extension requested itself: only the first
// `limit` replies (or quote tweets) are checked, and nothing in it can queue another fetch
export interface FetchedPage {
	kind: 'replies' | 'quotes';
	limit: number; // 0 = the whole page
	// filled in: how many were kept, and the cursor of the next page if there is one
	result?: { checked: number; cursor?: string; verified?: number };
}

const entryIdOf = (entry: any): string => String(entry?.entryId ?? entry?.entry_id ?? '');

// where the next page of a timeline starts, if it has one
function nextCursorOf(entries: any[]): string | undefined {
	for (const en of entries) {
		const c = en?.content;
		const type = c?.cursorType ?? c?.cursor_type;
		if (entryIdOf(en).startsWith('cursor-') && typeof c?.value === 'string' && type !== 'Top') {
			return c.value;
		}
	}
	return undefined;
}

// whether a tweet's author has a blue checkmark
function blueAuthored(tweetResult: any): boolean {
	const t = tweetResult?.tweet ?? tweetResult;
	const author = t?.core?.user_results?.result;
	if (author?.__typename !== 'User') return false;
	normalizeUser(author);
	return !!author.is_blue_verified;
}

// blue checkmark replies (or quote tweets) in a page. x.com lists them first, so this is what
// decides whether the pages after it are worth fetching
function countBlueInPage(entries: any[], kind: 'replies' | 'quotes'): number {
	let n = 0;
	for (const en of entries) {
		const id = entryIdOf(en);
		if (kind === 'quotes') {
			if (id.startsWith('tweet-') && blueAuthored(en?.content?.itemContent?.tweet_results?.result)) n++;
		} else if (id.startsWith('conversationthread-')) {
			for (const it of en?.content?.items ?? []) {
				if (blueAuthored(it?.item?.itemContent?.tweet_results?.result)) n++;
			}
		}
	}
	return n;
}

// replies in a thread page: the items of its conversation threads
function countReplies(entries: any[]): number {
	let n = 0;
	for (const en of entries) {
		if (!entryIdOf(en).startsWith('conversationthread-')) continue;
		const items = en?.content?.items;
		n += Array.isArray(items) ? items.length : 1;
	}
	return n;
}

function limitFetchedEntries(entries: any[], fetched: FetchedPage): any[] {
	const limit = Math.max(0, Math.floor(Number(fetched.limit) || 0));
	if (fetched.kind === 'quotes') {
		const quotes = entries.filter(en => entryIdOf(en).startsWith('tweet-'));
		return limit > 0 ? quotes.slice(0, limit) : quotes;
	}
	// replies are the conversation threads. the focal tweet (already checked where it came from)
	// and the "related tweets" module are not replies, so they are left out
	const threads = entries.filter(en => entryIdOf(en).startsWith('conversationthread-'));
	if (limit <= 0) return threads;
	const kept: any[] = [];
	let left = limit;
	for (const thread of threads) {
		if (left <= 0) break;
		const items = thread?.content?.items;
		if (Array.isArray(items)) {
			thread.content.items = items.slice(0, left);
			left -= thread.content.items.length;
		} else {
			left -= 1;
		}
		kept.push(thread);
	}
	return kept;
}

export function HandleInstructionsResponse(
	e: CustomEvent<BlueBlockerEvent>,
	body: Body,
	config: CompiledConfig,
	fetched?: FetchedPage,
) {
	// replies and quotes fetched from the fetch queue are not covered by "pause user collection"
	if (fetched && config.suspendedBlockCollection) {
		config = { ...config, suspendedBlockCollection: false };
	}
	// pull the "instructions" object from the tweet
	// try the known paths first, then fall back to searching for an "instructions" array
	// so that a renamed wrapper key doesn't take the whole endpoint down
	const found = findInstructions(body, InstructionsPaths[e.detail.parsedUrl[1]]);
	if (found === undefined) {
		throw new Error(`failed to find instructions in response body for ${e.detail.parsedUrl[1]}`);
	}

	// accept both camelCase (old) and snake_case/__typename (new) instruction and entry shapes
	normalizeInstructions(found);

	// TODO: figure out how to do this cleanly
	// @ts-ignore
	const instructions: Instruction[] = found;

	console.debug(
		logstr,
		'parsed instructions:',
		e.detail.parsedUrl[1],
		instructions.map(i => i.type).join(', '),
	);

	// index every hydrated user in the response up front, so a stub that appears before (or without)
	// its hydrated copy in the entry order can still be filled in
	resetStubStats();
	const indexedUsers = indexUsers(body);

	// "instructions" should be an array, we need to iterate over it to find the "TimelineAddEntries" type
	let tweets = undefined;
	let isAddToModule = false;
	for (const value of instructions) {
		if (value.type === 'TimelineAddEntries' || value.type === 'TimelineAddToModule') {
			tweets = value;
			isAddToModule = value.type === 'TimelineAddToModule';
			break;
		}
	}
	if (tweets === undefined) {
		console.error(
			logstr,
			'response object does not contain an instruction to add entries',
			body,
		);
		return;
	}

	tweets.entries = tweets.entries || [];
	if (fetched) {
		const everything = tweets.entries;
		tweets.entries = limitFetchedEntries(everything, fetched);
		if (fetched.result) {
			fetched.result.cursor = nextCursorOf(everything);
			fetched.result.checked =
				fetched.kind === 'quotes' ? tweets.entries.length : countReplies(tweets.entries);
			// counted over the whole page, not just the part inside the limit
			fetched.result.verified = countBlueInPage(everything, fetched.kind);
		}
		console.log(
			logstr,
			`fetched ${fetched.kind} page: checking ${
				fetched.kind === 'quotes' ? tweets.entries.length : countReplies(tweets.entries)
			} of ${
				fetched.kind === 'quotes'
					? everything.filter(en => entryIdOf(en).startsWith('tweet-')).length
					: countReplies(everything.filter(en => entryIdOf(en).startsWith('conversationthread-')))
			} (limit ${fetched.limit || 'none'}, ${countBlueInPage(everything, fetched.kind)} by blue accounts on the page), next page ${
				nextCursorOf(everything) ? 'available' : 'none'
			}`,
		);
	} else if (e.detail.parsedUrl[1] === 'TweetDetail') {
		try {
			queueOpenedTweet(e, tweets.entries, config);
		} catch (error) {
			console.error(logstr, 'could not queue fetches for the opened tweet', error);
		}
	}
	if (isAddToModule) {
		// wrap AddToModule info so the handler can treat it the same (and unwrap it below)
		tweets.entries = [
			{
				content: {
					entryType: 'TimelineTimelineModule',
					items: tweets.moduleItems,
				},
			},
		];
	}

	const fetchReplies = !fetched && ReplyFetchEndpoints.has(e.detail.parsedUrl[1]);
	if (fetchReplies) resetFetchStats();

	// tweets object should now contain an array of all returned tweets
	for (const tweet of tweets.entries) {
		// parse each tweet for the user object
		switch (tweet?.content?.entryType) {
			case null:
				console.error(logstr, 'tweet structure does not match expectation', tweet);
				break;

			case 'TimelineTimelineItem':
				if (tweet.content.itemContent?.itemType == 'TimelineTweet') {
					ParseTimelineTweet(tweet.content, config, fetchReplies);
				} else if (tweet.content.itemContent?.itemType == 'TimelineUser') {
					const from_blue = e.detail.parsedUrl[1] == 'BlueVerifiedFollowers';
					ParseTimelineUser(tweet.content.itemContent, config, from_blue);
				}
				break;

			case 'TimelineTimelineModule':
				for (const innerTweet of tweet.content.items || []) {
					ParseTimelineTweet(innerTweet.item, config, fetchReplies);
				}
				break;

			default:
				if (!IgnoreTweetTypes.has(tweet.content.entryType)) {
					throw {
						message: `unexpected tweet type found: ${tweet?.content?.entryType}`,
						name: 'TweetType',
						tweet,
					};
				}
		}
	}

	if (fetchReplies && (config.fetchReplies || config.fetchQuoteTweets)) {
		console.log(
			logstr,
			`${e.detail.parsedUrl[1]}: queued fetches for ${fetchStats.queued} blue checkmark tweets (skipped: ${fetchStats.promoted} promoted, ${fetchStats.retweetOrReply} retweets/replies, ${fetchStats.notBlue} not by a blue account)`,
		);
	}

	// one summary line per response, so a console log shows whether stubs are being resolved.
	// (the checks above run synchronously up to their first await, which is where stubs are handled)
	console.debug(
		logstr,
		`${e.detail.parsedUrl[1]}: ${indexedUsers} hydrated users, ${stubStats.seen} partial users (${stubStats.resolved} resolved, ${stubStats.unresolved} unresolved)`,
		...stubStats.samples,
	);

	if (isAddToModule) {
		tweets.moduleItems = tweets.entries?.[0]?.content?.items || [];
		delete tweets.entries;
	}
}
interface Body {
	data: {
		[key: string]: {
			home_timeline_urt?: Instruction[];
			result?: {
				timeline_v2: {
					timeline: { instructions: Instruction[] };
				};
			};
			instructions?: Instruction[];
		};
	};
}

// TODO: double check this interface
interface Instruction {
	type: string;
	direction?: string;
	moduleItems?: any;
	entries?: Entry[];
}

interface Entry {
	entryId?: string;
	sortIndex?: string;
	content: {
		itemContent?: {
			itemType: string;
		};
		entryType: string;
		items?: any[];
	};
}
