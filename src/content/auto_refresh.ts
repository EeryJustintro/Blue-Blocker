// Optional: reload the x.com tab every few minutes (the autoRefreshMinutes setting, 0 = never).
// A stopgap for a tab that stops working when it is left open for a long time.
//
// A reload throws away what is waiting in memory, so it is put off while the user is typing and
// while reply/quote fetches are still running.

import { api, logstr, DefaultOptions } from '../constants';
import { FetchesBusy } from '../models/reply_fetcher';

const RetryMs = 15e3;
// reload anyway after waiting this long for a good moment
const MaxDeferMs = 2 * 60e3;

let timer: number | undefined;

function userIsTyping(): boolean {
	const el = document.activeElement as HTMLElement | null;
	if (!el) return false;
	const tag = el.tagName;
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function schedule(minutes: number) {
	clearTimeout(timer);
	timer = undefined;
	if (!(minutes > 0)) {
		console.log(logstr, 'auto refresh: off');
		return;
	}
	console.log(logstr, `auto refresh: reloading this tab in ${minutes} minute${minutes === 1 ? '' : 's'}`);
	timer = setTimeout(() => attempt(Date.now()), minutes * 60e3) as unknown as number;
}

function attempt(since: number) {
	const waited = Date.now() - since;
	const reason = userIsTyping() ? 'you are typing' : FetchesBusy() ? 'fetches are still running' : '';
	if (reason && waited < MaxDeferMs) {
		console.log(logstr, `auto refresh: waiting, ${reason}`);
		timer = setTimeout(() => attempt(since), RetryMs) as unknown as number;
		return;
	}
	console.log(
		logstr,
		reason ? `auto refresh: reloading now, ${reason} for ${Math.round(waited / 1e3)}s` : 'auto refresh: reloading now',
	);
	location.reload();
}

function minutesOf(value: unknown): number {
	return Math.max(0, Math.floor(Number(value) || 0));
}

api.storage.sync.get({ autoRefreshMinutes: DefaultOptions.autoRefreshMinutes }).then(items => {
	schedule(minutesOf(items.autoRefreshMinutes));
});
api.storage.sync.onChanged.addListener(items => {
	if (items.hasOwnProperty('autoRefreshMinutes')) {
		schedule(minutesOf(items.autoRefreshMinutes.newValue));
	}
});
