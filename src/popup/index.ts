import { api, DefaultOptions, logstr } from '../constants.js';
import { abbreviate, commafy } from '../utilities.js';
import { QueueLength } from '../background/db.js';
import { ClearQueue, ExportQueue, ImportQueue } from '../queue_tools.js';
import './style.css';

function checkHandler(
	target: HTMLInputElement,
	config: Config,
	key: string,
	options: {
		optionName?: string;
		callback?: (t: HTMLInputElement, startup: boolean) => void;
		statusText?: string;
	} = {},
) {
	// @ts-ignore
	const value = config[key];
	const optionName = options.optionName ?? target.id + '-option';
	const statusText = options.statusText ?? 'saved';

	target.checked = value;
	const ele = [...document.getElementsByName(target.id)] as HTMLInputElement[];
	ele.forEach(label => {
		if (value) {
			label.classList.add('checked');
		} else {
			label.classList.remove('checked');
		}
	});

	(
		options.callback ??
		(() => {
			document
				.getElementsByName(optionName)
				.forEach(e => (e.style.display = value ? '' : 'none'));
		})
	)(target, true);

	const callback =
		options.callback ??
		(() => {
			updateSavedStatus(target.id + '-status');
			document
				.getElementsByName(optionName)
				.forEach(e => (e.style.display = target.checked ? '' : 'none'));
		});

	target.addEventListener('input', e => {
		const target = e.target as HTMLInputElement;
		api.storage.sync
			.set({
				[key]: target.checked,
			})
			.then(() => console.debug(logstr, 'saved value', target.checked, 'in', `config.${key}`))
			.then(() => callback(target, false))
			.then(() => {
				// update the checkmark last so that it can be used as the saved status indicator as well
				ele.forEach(label => {
					if (target.checked) {
						label.classList.add('checked');
					} else {
						label.classList.remove('checked');
					}
				});
			});
	});
}

function checkHandlerArrayToString(target: HTMLInputElement, config: Config, key: string) {
	// @ts-ignore
	const value: string[] = config[key];
	target.value = value.join(', ');

	let timeout: number | null = null;
	target.addEventListener('input', e => {
		if (timeout) {
			clearTimeout(timeout);
		}
		timeout = setTimeout(() => updateDisallowedWordsInUsernames(e), 1000);
	});
}

function inputMirror(
	name: string,
	value: any,
	onInput: (e: Event) => void,
	onInputEvent: keyof HTMLElementEventMap = 'input',
) {
	const ele = [...document.getElementsByName(name)] as HTMLInputElement[];
	ele.forEach(input => {
		input.value = value;
		input.addEventListener(onInputEvent, onInput);
		input.addEventListener(onInputEvent === 'input' ? 'change' : 'input', _e => {
			const e = _e.target as HTMLInputElement;
			ele.filter(i => i !== e).forEach(i => (i.value = e.value));
		});
	});
}

function sliderMirror(
	name: string,
	key: 'popupTimer' | 'blockInterval' | 'blockIntervalRandomness' | 'popupSize' | 'popupOpacity',
	config: Config,
	options: { onInput?: (e: Event, ele: HTMLInputElement[]) => any; unit?: string } = {},
) {
	const unit = options.unit ?? 's';
	const ele = [...document.getElementsByName(name)] as HTMLInputElement[];
	ele[0].value = config[key].toString();
	const onInput =
		options?.onInput ??
		((_e: Event) => {
			const target = _e.target as HTMLInputElement;
			ele.forEach(i => (i.value = target.value));
			document
				.getElementsByName(target.name + '-value')
				.forEach(v => (v.textContent = target.value.toString() + unit));
		});
	onInput({ target: ele[0] } as unknown as Event, ele);
	ele.forEach(input => {
		const value = config[key].toString();
		input.value = value;
		input.addEventListener('input', e =>
			onInput(
				e,
				ele.filter(i => i !== e.target),
			),
		);
		input.addEventListener('change', e => {
			const target = e.target as HTMLInputElement;
			const targetValue = parseInt(target.value);
			const textValue = targetValue.toString() + unit;
			document
				.getElementsByName(target.name + '-value')
				.forEach(e => (e.innerText = textValue));
			api.storage.sync
				.set({
					[key]: targetValue,
				})
				.then(() =>
					console.debug(logstr, 'saved value', targetValue, 'in', `config.${key}`),
				)
				.then(() => updateSavedStatus(target.name + '-status'));
		});
	});
}

function exportSafelist() {
	api.storage.sync.get({ unblocked: {} }).then(items => {
		// the unblocked list needs to be put into a different format for export
		const safelist = items.unblocked as { [k: string]: string | undefined };
		const content =
			'user_id,screen_name\n' +
			Object.entries(safelist)
				.map(i => i[0] + ',' + (i[1] ?? "this user's @ is not stored"))
				.join('\n');
		const e = document.createElement('a');
		e.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(content);
		e.target = '_blank';
		e.download = 'BlueBlockerSafelist.csv';
		e.click();
	});
}

function updateDisallowedWordsInUsernames(changeEvent: Event) {
	const target = changeEvent.target as HTMLInputElement;
	let wordList = target.value.split(',');
	wordList = wordList
		.map(word =>
			// trim white space
			word
				.trim()
				//remove double spaces
				.replace(/ {2,}/g, ' '),
		)
		.filter(w => w);
	api.storage.sync
		.set({ disallowedWords: wordList })
		.then(() => console.debug(logstr, 'saved value', wordList, 'in config.disallowedWords'))
		.then(() => updateSavedStatus('blockstrings-status'));
}

// start this immediately so that it's ready when the document loads
const popupPromise = api.storage.local.get({ popupActiveTab: 'general' });

function updateSavedStatus(name: string, savedText = 'saved') {
	// Update status to let user know options were saved.
	document.getElementsByName(name).forEach(status => {
		status.textContent = savedText;
		setTimeout(() => (status.textContent = null), 1000);
	});
}

// restore state from storage
document.addEventListener('DOMContentLoaded', () => {
	const version = document.getElementById('version') as HTMLElement;
	version.textContent = 'v' + api.runtime.getManifest().version;

	const tabs: {
		[k: string]: { button: HTMLAnchorElement; content: HTMLDivElement; scroll: boolean };
	} = {};

	let popupActiveTab: string;

	function selectTab(tab: string) {
		if (tab === popupActiveTab) {
			return;
		}

		if (!tabs.hasOwnProperty(tab)) {
			if (tab != 'quick' && tab != 'advanced') {
				throw new Error(
					'invalid tab value. must be one of: ' +
						Object.values(tabs)
							.map(x => `'${x}'`)
							.join(', ') +
						'.',
				);
			}
			// Gracefully migrate users to new tabs
			tab = 'general';
		}

		tabs[tab].content.style.display = 'block';
		tabs[tab].button.style.flexGrow = '1000';

		const tabButtonBorder = tabs[tab].button.getElementsByTagName('div')[0] as HTMLElement;
		tabButtonBorder.style.borderBottomWidth = '5px';

		if (tabs[tab].scroll) {
			document.body.style.overflowY = '';
		} else {
			document.body.style.overflowY = 'hidden';
		}

		if (popupActiveTab) {
			tabs[popupActiveTab].content.style.display = 'none';
			tabs[popupActiveTab].button.style.flexGrow = '';

			const tabButtonBorder = tabs[popupActiveTab].button.getElementsByTagName(
				'div',
			)[0] as HTMLElement;
			tabButtonBorder.style.borderBottomWidth = '0';
		}

		popupActiveTab = tab;
		api.storage.local.set({
			popupActiveTab,
		});
	}

	function registerTab(tab: string, options: { buttonId?: string; scroll?: boolean } = {}) {
		const button = document.getElementById(
			options.buttonId ?? 'button-' + tab,
		) as HTMLAnchorElement;

		const content = document.getElementById(tab) as HTMLDivElement;
		content.style.display = 'none';
		tabs[tab] = {
			button,
			content,
			scroll: options.scroll ?? false,
		};

		button.addEventListener('click', () => selectTab(tab));
		console.debug(logstr, 'registered tab', tab, tabs[tab]);
	}

	registerTab('general');
	registerTab('verified');
	registerTab('moderation');
	registerTab('appearance');
	popupPromise
		.then(items =>
			// change old installation tabs to general tab on first startup
			tabs.hasOwnProperty(items.popupActiveTab) ? items : { popupActiveTab: 'general' },
		)
		.then(items => selectTab(items.popupActiveTab));

	// checkboxes
	const blockedUsersCount = document.getElementById('blocked-users-count') as HTMLElement;
	const blockedUserQueueLength = document.getElementById(
		'blocked-user-queue-length',
	) as HTMLElement;
	const suspendBlockCollection = document.getElementById(
		'suspend-block-collection',
	) as HTMLInputElement;
	const showBlockPopups = document.getElementById('show-block-popups') as HTMLInputElement;
	const muteInsteadOfBlock = document.getElementById('mute-instead-of-block') as HTMLInputElement;
	const blockFollowing = document.getElementById('block-following') as HTMLInputElement;
	const blockFollowers = document.getElementById('block-followers') as HTMLInputElement;
	const skipFollowingQrts = document.getElementById('skip-following-qrts') as HTMLInputElement;
	const skipVerified = document.getElementById('skip-verified') as HTMLInputElement;
	const skipAffiliated = document.getElementById('skip-affiliated') as HTMLInputElement;
	const skip1Mplus = document.getElementById('skip-1mplus') as HTMLInputElement;
	const blockPromoted = document.getElementById('block-promoted-tweets') as HTMLInputElement;
	const blockForUse = document.getElementById('block-for-use') as HTMLInputElement;
	const skipCheckmark = document.getElementById('skip-checkmark') as HTMLInputElement;
	const disallowedWordsCheckmark = document.getElementById('blockstrings') as HTMLInputElement;
	const disallowedWordsInput = document.getElementById('blockstrings-input') as HTMLInputElement;

	api.storage.sync.get(DefaultOptions).then(_config => {
		const config = _config as Config;
		checkHandler(suspendBlockCollection, config, 'suspendedBlockCollection', {
			callback(target: HTMLInputElement, startup: boolean) {
				if (!startup) {
					updateSavedStatus(target.id + '-status', target.checked ? 'paused' : 'resumed');
				}
				api.action.setIcon({
					path: target.checked ? '/icon/icon-128-greyscale.png' : '/icon/icon-128.png',
				});
			},
		});
		checkHandler(showBlockPopups, config, 'showBlockPopups');
		checkHandler(muteInsteadOfBlock, config, 'mute');
		checkHandler(blockFollowing, config, 'blockFollowing');
		checkHandler(blockFollowers, config, 'blockFollowers');
		checkHandler(skipFollowingQrts, config, 'skipFollowingQrts');
		checkHandler(
			document.getElementById('fetch-replies') as HTMLInputElement,
			config,
			'fetchReplies',
		);
		checkHandler(
			document.getElementById('fetch-quoted-replies') as HTMLInputElement,
			config,
			'fetchQuotedReplies',
			{ optionName: 'none' },
		);
		checkHandler(
			document.getElementById('fetch-quote-tweets') as HTMLInputElement,
			config,
			'fetchQuoteTweets',
		);
		checkHandler(
			document.getElementById('fetch-dynamic') as HTMLInputElement,
			config,
			'fetchDynamic',
			{ optionName: 'none' },
		);
		// whole numbers >= 0, where 0 means no limit (or the whole page, for the per-tweet limits)
		for (const [name, key] of [
			['daily-block-cap', 'dailyBlockCap'],
			['hourly-fetch-cap', 'hourlyFetchCap'],
			['fetch-queue-limit', 'fetchQueueLimit'],
			['replies-per-tweet', 'replyLimitPerTweet'],
			['quotes-per-tweet', 'quoteLimitPerTweet'],
			['dynamic-min-verified', 'dynamicMinVerified'],
			['auto-refresh-minutes', 'autoRefreshMinutes'],
			['replies-max-pages', 'replyMaxPages'],
			['quotes-max-pages', 'quoteMaxPages'],
		] as const) {
			// the page maximums count the first page, so 1 is the lowest that makes sense
			const isMaxPages = name.endsWith('max-pages');
			const min = isMaxPages ? 1 : 0;
			inputMirror(name, config[key], e => {
				const target = e.target as HTMLInputElement;
				const value = Math.max(min, Math.floor(Number(target.value) || min));
				target.value = String(value);
				api.storage.sync
					.set({ [key]: value })
					.then(() => console.debug(logstr, 'saved value', value, 'in', `config.${key}`))
					.then(() => updateSavedStatus(target.name + '-status'));
			}, 'change');
		}
		checkHandler(skipVerified, config, 'skipVerified');
		checkHandler(skipAffiliated, config, 'skipAffiliated');
		checkHandler(skip1Mplus, config, 'skip1Mplus', {
			optionName: 'skip-follower-count-option',
		});
		checkHandler(blockPromoted, config, 'blockPromoted');
		checkHandler(blockForUse, config, 'blockForUse');
		checkHandler(skipCheckmark, config, 'skipBlueCheckmark', {
			callback(target: HTMLInputElement, startup: boolean) {
				if (!startup) {
					updateSavedStatus(target.id + '-status');
				}
				document
					.getElementsByName(target.id + '-option')
					.forEach(e => (e.style.display = target.checked ? '' : 'none'));
				document
					.querySelectorAll<HTMLElement>('[data-bb-skip-checkmark]')
					.forEach(e => (e.style.display = target.checked ? 'none' : ''));
			},
		});
		checkHandler(disallowedWordsCheckmark, config, 'blockDisallowedWords');
		checkHandlerArrayToString(disallowedWordsInput, config, 'disallowedWords');

		document
			.getElementsByName('skip-follower-count-value')
			.forEach(e => (e.innerText = abbreviate(config.skipFollowerCount)));
		inputMirror('skip-follower-count', config.skipFollowerCount, e => {
			const target = e.target as HTMLInputElement;
			const value = parseInt(target.value);
			const textValue = abbreviate(value);
			document
				.getElementsByName('skip-follower-count-value')
				.forEach(e => (e.innerText = textValue));
			api.storage.sync
				.set({
					skipFollowerCount: value,
				})
				.then(() =>
					console.debug(logstr, 'saved value', value, 'in config.skipFollowerCount'),
				)
				.then(() => updateSavedStatus(target.name + '-status'));
		});

		inputMirror('toasts-location', config.toastsLocation, e => {
			const target = e.target as HTMLInputElement;
			api.storage.sync
				.set({
					toastsLocation: target.value,
				})
				.then(() =>
					console.debug(logstr, 'saved value', target.value, 'in config.toastsLocation'),
				)
				.then(() => updateSavedStatus(target.name + '-status'));
		});

		const updateVariance = (interval: number, randomness: number) =>
			document
				.getElementsByName('variance')
				.forEach(e => (e.innerText = '±' + ((interval * randomness) / 100).toFixed(1) + 's'));
		sliderMirror('popup-timer', 'popupTimer', config);
		sliderMirror('popup-size', 'popupSize', config, { unit: '%' });
		sliderMirror('popup-opacity', 'popupOpacity', config, { unit: '%' });
		sliderMirror('block-interval-randomness', 'blockIntervalRandomness', config, {
			unit: '%',
			onInput(e, ele) {
				const target = e.target as HTMLInputElement;
				ele.forEach(i => (i.value = target.value));
				document
					.getElementsByName(target.name + '-value')
					.forEach(v => (v.textContent = target.value + '%'));
				config.blockIntervalRandomness = parseInt(target.value);
				updateVariance(config.blockInterval, config.blockIntervalRandomness);
			},
		});
		sliderMirror('block-interval', 'blockInterval', config, {
			onInput(e, ele) {
				const target = e.target as HTMLInputElement;
				const targetValue = parseInt(target.value);
				ele.forEach(i => (i.value = target.value));
				config.blockInterval = targetValue;
				updateVariance(targetValue, config.blockIntervalRandomness);
				document
					.getElementsByName(target.name + '-value')
					.forEach(v => (v.textContent = target.value.toString() + 's'));
			},
		});

		// safelist logic
		// import cannot be done here, only on a standalone page
		document
			.getElementsByName('export-safelist')
			.forEach(e => e.addEventListener('click', exportSafelist));
		document.getElementsByName('clear-safelist').forEach(e => {
			e.addEventListener('click', () =>
				api.storage.sync
					.set({ unblocked: {} })
					.then(() =>
						document
							.getElementsByName('safelist-status')
							.forEach(s => (s.innerText = 'cleared safelist.')),
					),
			);
		});
	});

	// set the block value immediately
	api.storage.local.get({ BlockCounter: 0 }).then(items => {
		blockedUsersCount.textContent = commafy(items.BlockCounter);
	});
	api.storage.local.onChanged.addListener(items => {
		if (items.hasOwnProperty('BlockCounter')) {
			blockedUsersCount.textContent = commafy(items.BlockCounter.newValue);
			QueueLength().then(count => {
				blockedUserQueueLength.textContent = commafy(count);
			});
		}
		if (items.hasOwnProperty('BlockQueue')) {
			blockedUserQueueLength.textContent = commafy(items.BlockQueue.newValue.length);
		}
		// if we want to add other values, add them here
	});

	QueueLength().then(count => {
		blockedUserQueueLength.textContent = commafy(count);
	});

	// queue export / import / clear. these live here because the queue page can't be opened on mobile
	const queueStatus = document.getElementById('queue-tools-status') as HTMLElement;
	const refreshQueueLength = () =>
		QueueLength().then(count => (blockedUserQueueLength.textContent = commafy(count)));
	let statusTimeout: number | undefined;
	const say = (text: string) => {
		queueStatus.textContent = text;
		clearTimeout(statusTimeout);
		statusTimeout = setTimeout(() => (queueStatus.textContent = ''), 8e3) as unknown as number;
	};

	document.getElementById('queue-export')!.addEventListener('click', async () => {
		try {
			const count = await ExportQueue();
			say(count ? `exported ${commafy(count)} users` : 'nothing to export, the queue is empty');
		} catch (e) {
			console.error(logstr, 'could not export queue:', e);
			say('could not export the queue');
		}
	});

	const importInput = document.getElementById('queue-import-file') as HTMLInputElement;
	importInput.addEventListener('change', async () => {
		const file = importInput.files?.[0];
		if (!file) {
			return;
		}
		say('importing...');
		try {
			const r = await ImportQueue(await file.text());
			say(
				`loaded ${commafy(r.loaded)} users (${commafy(r.failures)} failed, ${commafy(
					r.safelisted,
				)} safelisted)`,
			);
			refreshQueueLength();
		} catch (e) {
			console.error(logstr, 'could not import queue:', e);
			say((e as Error)?.message || 'could not import the file');
		} finally {
			importInput.value = ''; // so picking the same file again still fires
		}
	});

	// clearing asks for a second tap rather than a confirm() dialog, which mobile popups can suppress
	const clearButton = document.getElementById('queue-clear') as HTMLElement;
	let clearArmed: number | undefined;
	clearButton.addEventListener('click', async () => {
		if (clearArmed === undefined) {
			const count = await QueueLength();
			if (!count) {
				say('the queue is already empty');
				return;
			}
			clearButton.textContent = `tap again to clear ${commafy(count)}`;
			clearArmed = setTimeout(() => {
				clearButton.textContent = 'clear';
				clearArmed = undefined;
			}, 5e3) as unknown as number;
			return;
		}
		clearTimeout(clearArmed);
		clearArmed = undefined;
		clearButton.textContent = 'clear';
		try {
			const cleared = await ClearQueue();
			say(`cleared ${commafy(cleared)} users from the queue`);
			refreshQueueLength();
		} catch (e) {
			console.error(logstr, 'could not clear queue:', e);
			say('could not clear the queue');
		}
	});

	// forget the saved reply/quote fetch list
	document.getElementById('fetch-queue-clear')!.addEventListener('click', async () => {
		try {
			const items = await api.storage.local.get({ ReplyFetchQueue: [] });
			const n = (items.ReplyFetchQueue as unknown[]).length;
			await api.storage.local.set({ ReplyFetchQueue: [] });
			say(`cleared ${commafy(n)} waiting fetches`);
		} catch (e) {
			console.error(logstr, 'could not clear fetch queue:', e);
			say('could not clear the fetch list');
		}
	});

	// show the waiting reply/quote fetches
	const fetchList = document.getElementById('fetch-queue-list') as HTMLElement;
	const fetchCount = document.getElementById('fetch-queue-count') as HTMLElement;
	const renderFetchQueue = async () => {
		const items = await api.storage.local.get({ ReplyFetchQueue: [] });
		const jobs = items.ReplyFetchQueue as {
			kind: string;
			id: string;
			page: number;
			who?: string;
			note?: string;
			at: number;
		}[];
		fetchCount.textContent = String(jobs.length);
		fetchList.replaceChildren(
			...jobs.map(j => {
				const li = document.createElement('li');
				const mins = Math.max(0, Math.round((Date.now() - j.at) / 60e3));
				li.textContent = `${j.kind === 'quotes' ? 'quotes' : 'replies'} of ${
					j.who ?? 'tweet ' + j.id
				}${j.page > 1 ? ' p' + j.page : ''}${j.note ? ' (' + j.note + ')' : ''} · ${mins}m ago`;
				return li;
			}),
		);
	};
	renderFetchQueue().catch(() => undefined);
	api.storage.onChanged.addListener(changes => {
		if (changes.ReplyFetchQueue) renderFetchQueue().catch(() => undefined);
	});
});
