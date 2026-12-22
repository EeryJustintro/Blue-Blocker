let _api: {
	action: typeof chrome.action | typeof browser.browserAction;
	runtime: typeof chrome.runtime;
	storage: typeof chrome.storage | typeof browser.storage;
	tabs: typeof chrome.tabs | typeof browser.tabs;
	management: typeof chrome.management | typeof browser.management;
};
// Pick the correct extension namespace. Firefox exposes `browser`, while
// Chromium browsers expose `chrome`. Some recent Chromium builds (and a few
// forks like Brave/Helium) also define a partial `browser` global, so we can't
// rely on `browser` existing meaning we're on Firefox. We detect the real root
// by checking which namespace actually has a usable `runtime`.
// @ts-ignore - `browser` may be undefined in Chromium
const _root: any = typeof browser !== 'undefined' && browser?.runtime ? browser : chrome;
_api = {
	runtime: _root.runtime,
	storage: _root.storage,
	// Manifest V3 (Chrome) uses `action`; Manifest V2 (Firefox) uses `browserAction`.
	action: _root.action ?? _root.browserAction,
	// @ts-ignore - only present on Firefox
	contentScripts: _root.contentScripts,
	tabs: _root.tabs,
	management: _root.management,
};
export const api = _api;
export const logstr: string = '[Blue Blocker]';
export const DefaultOptions: Config = {
	// by default, spare as many people as possible
	// let the user decide if they want to be stricter
	suspendedBlockCollection: false,
	toastsLocation: 'bottom-left',
	showBlockPopups: true,
	mute: false,
	blockFollowing: false,
	blockFollowers: false,
	skipFollowingQrts: false,
	skipBlueCheckmark: false,
	skipVerified: true,
	skipAffiliated: true,
	skip1Mplus: true,
	blockInterval: 15,
	// how much the block interval varies, as a percent of the interval (0-100)
	blockIntervalRandomness: 30,
	// most blocks/mutes in any rolling 24 hours. 0 = no limit
	dailyBlockCap: 0,
	// fetch the first page of replies under tweets from blue checkmark accounts and check those too
	fetchReplies: false,
	// ...and also under tweets that those accounts' quote tweets point at
	fetchQuotedReplies: false,
	fetchQuoteTweets: false,
	replyLimitPerTweet: 10,
	quoteLimitPerTweet: 10,
	replyMaxPages: 4,
	// stop paging a thread once a page has this many blue checkmark replies or fewer. x.com lists
	// them first, so a page with few means the pages after it have none
	fetchDynamic: true,
	dynamicMinVerified: 3,
	// reload the x.com tab every this many minutes. 0 = never
	autoRefreshMinutes: 0,
	quoteMaxPages: 4,
	// most reply fetches in any rolling hour. 0 = no limit
	hourlyFetchCap: 30,
	fetchQueueLimit: 30,
	popupTimer: 10,
	// popup (toast) size and opacity, as percents
	popupSize: 100,
	popupOpacity: 90,
	skipFollowerCount: 1e6,
	soupcanIntegration: false,
	blockPromoted: false,
	blockDisallowedWords: false,
	disallowedWords: [],

	// this isn"t set, but is used
	// TODO: when migrating to firefox manifest v3, check to see if sets can be stored yet
	unblocked: {},
	blockForUse: false,
};
export const Headers = [
	// set by function:
	// "content-type",
	// "content-length",
	// "x-csrf-token",  // this is a special one with special logic
	// set by fetch:
	// "host",
	// "origin",
	// "referer",
	// "connection",
	// "keep-alive",
	// loaded from requests:
	'accept',
	'accept-encoding',
	'accept-language',
	'authorization',
	'sec-ch-ua',
	'sec-ch-ua-mobile',
	'sec-ch-ua-platform',
	'sec-fetch-dest',
	'sec-fetch-mode',
	'sec-fetch-site',
	'user-agent',
	'x-client-uuid',
	'x-twitter-active-user',
	'x-twitter-auth-type',
	'x-twitter-client-language',
];
export const [HistoryStateBlocked, HistoryStateUnblocked, HistoryStateGone] = [0, 1, 2];
export const ReasonExternal: number = -1;
export const ReasonBlueVerified: number = 0;
export const ReasonNftAvatar: number = 1;
export const ReasonBusinessVerified: number = 2;
export const ReasonTransphobia: number = 3;
export const ReasonPromoted: number = 4;
export const ReasonDisallowedWordsOrEmojis: number = 5;
export const ReasonUsingBlueFeatures: number = 6;
export const ReasonMap = {
	[ReasonBlueVerified]: 'Twitter Blue verified',
	[ReasonNftAvatar]: 'NFT avatar',
	[ReasonBusinessVerified]: 'Twitter Business verified',
	[ReasonTransphobia]: 'transphobia',
	[ReasonPromoted]: 'promoting tweets',
	[ReasonDisallowedWordsOrEmojis]: 'disallowed words or emojis',
	[ReasonUsingBlueFeatures]: 'using Twitter Blue features',
};

export const emojiRegExp = RegExp(/^[\p{Emoji_Presentation}\u200d]+$/u, 'u');

export const LegacyVerifiedUrl: string =
	'https://gist.githubusercontent.com/travisbrown/b50d6745298cccd6b1f4697e4ec22103/raw/012009351630dc351e3a763b49bf24fa50ca3eb7/legacy-verified.csv';
export const Browser =
	api.runtime.getManifest()?.browser_specific_settings?.gecko === undefined
		? 'chrome'
		: 'firefox';
export const SoupcanExtensionId =
	Browser === 'chrome' ? 'hcneafegcikghlbibfmlgadahjfckonj' : 'soupcan@beth.lgbt';

// internal message actions
export const [
	IsVerifiedAction,
	AddToHistoryAction,
	RemoveFromHistoryAction,
	AddToQueueAction,
	PopFromQueueAction,
	ConsentGranted,
	OpenConsentPage,
	RateLimitAction,
] = [
	'is_verified',
	'add_user_to_history',
	'remove_user_from_history',
	'add_user_to_queue',
	'pop_user_from_queue',
	"consent_granted",
	"pop_consent",
	'rate_limit',
];
export const SuccessStatus: SuccessStatus = 'SUCCESS';
export const ErrorStatus: ErrorStatus = 'ERROR';

// multi-tab event keys
export const EventKey = 'MultiTabEvent';
export const ErrorEvent = 'ErrorEvent';
export const MessageEvent = 'MessageEvent';

export const IntegrationStateDisabled = 0;
export const IntegrationStateReceiveOnly = 1;
export const IntegrationStateSendAndReceive = 2;
export const IntegrationStateSendOnly = 3;
