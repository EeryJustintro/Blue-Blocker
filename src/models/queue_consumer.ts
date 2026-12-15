import { logstr } from '../constants';
import { RefId } from '../utilities';

const criticalPointKey = 'QueueConsumerCriticalPoint';
// this class provides to make sure there is only one consumer running per browser instance.
// this should hold true for multiple windows and multiple tabs all running the same code.
export class QueueConsumer {
	storage: typeof chrome.storage.local | typeof browser.storage.local;
	func: () => Promise<void>;
	interval: (
		storage: typeof chrome.storage.local | typeof browser.storage.local,
	) => Promise<number>;
	randomness?: (
		storage: typeof chrome.storage.local | typeof browser.storage.local,
	) => Promise<number>;
	private _timeout: number | null;
	private _interval: number;
	// how far each run may land from the interval, as a fraction of it: 0.3 = +-30%
	private _randomness: number;
	private _func_timeout: number | null;
	private _refId: number;
	/**
		storage: the storage type used to sync tabs. likely chrome.storage.local
		func: async function used to consume from the queue. reject stops consumer, resolve queues next run
		interval_func: async function to retrieve cadence with which func should run. accepts storage as first arg
		randomness_func: optional async function returning how random the cadence is, as a fraction of the interval (0-1)
	*/
	constructor(
		storage: typeof chrome.storage.local | typeof browser.storage.local,
		func: () => Promise<any>,
		interval_func: (
			storage: typeof chrome.storage.local | typeof browser.storage.local,
		) => Promise<number>,
		randomness_func?: (
			storage: typeof chrome.storage.local | typeof browser.storage.local,
		) => Promise<number>,
	) {
		// idk
		this.storage = storage;
		this.func = func;
		this.interval = interval_func;
		this.randomness = randomness_func;
		this._randomness = 0.1;
		this._timeout = null;
		this._interval = 100;
		this._func_timeout = null;
		this._refId = RefId(); // consumer is assigned to a tab, so keep it in the class
	}
	async getCriticalPoint(): Promise<boolean> {
		// console.debug(logstr, this._refId, "attempting to obtain critical point");
		let cpRefId = null;
		do {
			this._interval = await this.interval(this.storage);
			if (this.randomness) {
				const randomness = Number(await this.randomness(this.storage));
				this._randomness = Math.min(Math.max(Number.isFinite(randomness) ? randomness : 0.1, 0), 1);
			}
			const cp = (await this.storage.get({ [criticalPointKey]: null }))[criticalPointKey];
			// cp === null: the critical point is up for grabs
			// cp.refId === this.refId: we have the critical point, so we should update the checkin time
			// cp.refId !== this.refId: we do not have the critical point
			// 	cp.refId !== this.refId && cp.time > now: another tab is running the consumer and is active
			// 	cp.refId !== this.refId && cp.time <= now: another tab is running the consumer and is inactive
			if (!cp || cp.refId === this._refId || cp.time <= new Date().valueOf()) {
				// try to access the critical point
				await this.storage.set({
					[criticalPointKey]: {
						refId: this._refId,
						// the lock has to outlast the longest possible wait, or another tab could take
						// over the consumer in the middle of a long (randomly drawn) delay
						time:
							new Date().valueOf() +
							(this._interval || 0) * (1 + this._randomness) * 1.5,
					},
				});
				await new Promise(r => setTimeout(r, 10)); // wait a second to make sure any other sets have resolved
				cpRefId = (await this.storage.get({ [criticalPointKey]: null }))[criticalPointKey]
					?.refId;
			} else {
				// console.debug(logstr, this._refId, "failed to obtain critical point");
				return false;
			}
		} while (cpRefId !== this._refId);
		// console.debug(logstr, this._refId, "obtained critical point");
		return true;
	}
	async releaseCriticalPoint() {
		const cp = (await this.storage.get({ [criticalPointKey]: null }))[criticalPointKey];
		if (cp?.refId === this._refId && cp.time > new Date().valueOf()) {
			// critical point belongs to us, so we can safely release it
			// console.debug(logstr, this._refId, "released critical point");
			await this.storage.set({ [criticalPointKey]: null });
		}
	}
	entropy(): number {
		// uniform in [-variance, +variance], where variance is the interval times the randomness setting
		const variance = this._interval * this._randomness;
		const offset = Math.random() * variance * 2 - variance;
		// never schedule the next run less than a second out, however random the setting is
		return Math.max(offset, Math.min(1000, this._interval) - this._interval);
	}
	async sync() {
		// console.debug(logstr, this._refId, "syncing. _interval:", this._interval, "_timeout:", this._timeout, "_func_timeout:", this._func_timeout);
		if (await this.getCriticalPoint()) {
			// we got and/or already had the critical point
			// if we just got it, func will be null and we can schedule it
			// if we already had it, it already finished or its waiting on queue
			if (this._func_timeout === null) {
				const delay = this._interval + this.entropy();
				console.log(
					logstr,
					`next queue check in ${(delay / 1000).toFixed(1)}s (interval ${(
						this._interval / 1000
					).toFixed(1)}s, randomness ${Math.round(this._randomness * 100)}%)`,
				);
				this._func_timeout = setTimeout(
					() =>
						this.func()
							.then(() => {
								this._func_timeout = null;
								this.sync();
							})
							.catch(() => this.stop()),
					delay,
				);
			}
			this._timeout = null; // set timeout to null, just for the running check in start
		} else {
			// we couldn't get the critical point, so cancel func if its scheduled, then set timeout to check again
			if (this._func_timeout) {
				clearTimeout(this._func_timeout);
				this._func_timeout = null;
			}
			this._timeout = setTimeout(() => this.sync(), this._interval);
		}
		// console.debug(logstr, this._refId, "finished syncing. _interval:", this._interval, "_timeout:", this._timeout, "_func_timeout:", this._func_timeout);
	}
	start() {
		if (this._timeout || this._func_timeout) {
			// we're already running
			return;
		}
		console.log(logstr, 'queue consumer started');
		this.sync();
	}
	stop() {
		if (this._timeout) {
			clearTimeout(this._timeout);
			this._timeout = null;
		}
		if (this._func_timeout) {
			clearTimeout(this._func_timeout);
			this._func_timeout = null;
		}
		this.releaseCriticalPoint();
		console.log(logstr, 'queue consumer stopped');
	}
}
