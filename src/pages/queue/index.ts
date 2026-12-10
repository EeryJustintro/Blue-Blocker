import { commafy, FormatLegacyName, UsernameElement } from '../../utilities';
import { api, logstr } from '../../constants';
import { AddUserToQueue, ClearQueue, ConnectDb, queueDbStore, WholeQueue } from '../../background/db';
import '../style.css';
import './style.css';

async function unqueueUser(user_id: string, screen_name: string, safelist: boolean) {
	// because this page holds onto the critical point, we can modify the queue
	// without worrying about if it'll affect another tab
	if (safelist) {
		api.storage.sync.get({ unblocked: {} }).then(items => {
			items.unblocked[String(user_id)] = screen_name;
			api.storage.sync.set(items);
		});
	}

	ConnectDb()
		.then(db => {
			return new Promise<void>((resolve, reject) => {
				const transaction = db.transaction([queueDbStore], 'readwrite');
				transaction.onabort = transaction.onerror = reject;
				const store = transaction.objectStore(queueDbStore);
				store.delete(user_id);
				transaction.commit();
				transaction.oncomplete = () => resolve();
			});
		})
		.catch(e => {
			console.error(logstr, 'could not remove user from queue:', e);
		});
}

function loadQueue() {
	WholeQueue().then(cue => {
		const queueDiv = document.getElementById('block-queue') as HTMLElement;

		if (cue.length === 0) {
			queueDiv.textContent = 'your block queue is empty';
			return;
		} else if (cue.length >= 10e3) {
			const dbLimitReached = document.getElementById('db-limit-reached') as HTMLElement;
			dbLimitReached.style.display = 'block';
		}

		queueDiv.innerText = '';

		cue.forEach(item => {
			const { user, user_id } = item;
			const div = document.createElement('div');

			const p = UsernameElement(item.user.name, item.user.screen_name);
			div.appendChild(p);

			const remove = document.createElement('button');
			remove.onclick = () => {
				div.removeChild(remove);
				unqueueUser(user_id, user.screen_name, false).then(() => {
					console.log(logstr, `removed ${FormatLegacyName(user)} from queue`);
					queueDiv.removeChild(div);
				});
			};
			remove.textContent = 'remove';
			div.appendChild(remove);

			const never = document.createElement('button');
			never.onclick = () => {
				div.removeChild(never);
				unqueueUser(user_id, user.screen_name, true).then(() => {
					console.log(
						logstr,
						`removed and safelisted ${FormatLegacyName(user)} from queue`,
					);
					queueDiv.removeChild(div);
				});
			};
			never.textContent = 'never block';
			div.appendChild(never);

			queueDiv.appendChild(div);
		});
	});
}
loadQueue();

document.addEventListener('DOMContentLoaded', () => {
	const importButton = document.getElementById('import-button') as HTMLElement;
	const importArrow = document.getElementById('import-arrow') as HTMLElement;
	const importBlock = document.getElementById('importer') as HTMLElement;

	importButton.addEventListener('click', e => {
		switch (importArrow.innerText) {
			case '▾':
				importBlock.style.display = 'block';
				importArrow.innerText = '▴';
				break;
			case '▴':
				importBlock.style.display = '';
				importArrow.innerText = '▾';
				break;
			default:
			// what?
		}
	});

	const status = document.getElementById('queue-status') as HTMLElement;

	document.getElementById('export-button')!.addEventListener('click', async () => {
		try {
			// everything, not just the 10,000 the page displays. the format is the one import reads
			// the queue pops its first entry next, and import adds users in file order (last added =
			// popped first), so the file is written back to front to keep the order after a re-import
			const users = (await WholeQueue(undefined)).reverse().map(u => {
				const out: BlockUser = {
					user_id: u.user_id,
					user: { name: u.user.name, screen_name: u.user.screen_name },
					reason: u.reason,
				};
				if (u.external_reason) {
					out.external_reason = u.external_reason;
				}
				return out;
			});
			if (users.length === 0) {
				status.textContent = 'nothing to export, the queue is empty';
				return;
			}
			const url = URL.createObjectURL(
				new Blob([JSON.stringify(users, null, '\t')], { type: 'application/json' }),
			);
			const a = document.createElement('a');
			a.href = url;
			a.download = 'BlueBlockerQueue.json';
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 10e3);
			status.textContent = `exported ${commafy(users.length)} users`;
		} catch (e) {
			console.error(logstr, 'could not export queue:', e);
			status.textContent = 'could not export the queue, see the console';
		}
	});

	document.getElementById('clear-button')!.addEventListener('click', async () => {
		const count = await WholeQueue(undefined).then(q => q?.length ?? 0);
		if (count === 0) {
			status.textContent = 'the queue is already empty';
			return;
		}
		if (
			!confirm(
				`Remove all ${commafy(count)} users from the queue? They will not be blocked or muted. Export first if you may want them back.`,
			)
		) {
			return;
		}
		try {
			const cleared = await ClearQueue();
			status.textContent = `cleared ${commafy(cleared)} users from the queue`;
			console.log(logstr, `cleared ${cleared} users from the queue`);
			loadQueue();
		} catch (e) {
			console.error(logstr, 'could not clear queue:', e);
			status.textContent = 'could not clear the queue, see the console';
		}
	});

	const defaultInputText = 'Click or Drag to Import File';
	const input = document.getElementById('block-import') as HTMLInputElement;
	const importLabel = document.getElementById('block-import-label') as HTMLElement;
	const inputStatus = importLabel.firstElementChild as HTMLElement;
	inputStatus.innerText = defaultInputText;
	let timeout: number | null = null;

	function onInput(files: FileList | null | undefined) {
		if (timeout) {
			clearTimeout(timeout);
		}

		if (!files?.length) {
			return;
		}

		const reader = new FileReader();
		let loaded: number = 0;
		let failures: number = 0;
		let safelisted: number = 0;
		reader.addEventListener('load', async l => {
			inputStatus.innerText = 'importing...';
			try {
				// @ts-ignore
				const payload = l.target.result as string;
				const userList = JSON.parse(payload);
				if (!Array.isArray(userList)) {
					throw new Error('file must contain a json array of users');
				}
				const items = await api.storage.sync.get({ unblocked: {} });
				const safelist = items.unblocked as { [k: string]: string | null };
				for (const user of userList as BlockUser[]) {
					// explicitly check to make sure all fields are populated. one bad entry
					// is counted and skipped instead of abandoning the rest of the file
					if (
						user?.user_id === undefined ||
						user?.user?.name === undefined ||
						user?.user?.screen_name === undefined ||
						user?.reason === undefined
					) {
						console.error(logstr, 'user object could not be processed:', user);
						failures++;
						continue;
					}
					if (safelist.hasOwnProperty(user.user_id)) {
						safelisted++;
						continue;
					}
					try {
						await AddUserToQueue(user);
						loaded++;
					} catch (e) {
						console.error(logstr, 'could not queue user:', user, e);
						failures++;
					}
				}
				console.log(
					logstr,
					'successfully loaded',
					loaded,
					'users into queue. failures:',
					failures,
					'safelisted (skipped):',
					safelisted,
				);
				inputStatus.innerText = `loaded ${commafy(loaded)} users into queue (${commafy(
					failures,
				)} failures, ${commafy(safelisted)} safelisted)`;
				loadQueue();
			} catch (_e) {
				const e = _e as Error;
				console.error(logstr, e);
				inputStatus.innerText = e.message;
			} finally {
				timeout = setTimeout(() => {
					inputStatus.innerText = 'Click or Drag to Import File';
					timeout = null;
				}, 10e3);
			}
		});
		for (const i of files) {
			reader.readAsText(i);
		}
	}

	input.addEventListener('input', e => {
		const target = e.target as HTMLInputElement;
		onInput(target.files);
	});
	importLabel.addEventListener('dragenter', e => e.preventDefault());
	importLabel.addEventListener('dragover', e => e.preventDefault());
	importLabel.addEventListener('drop', e => {
		e.preventDefault();
		onInput(e?.dataTransfer?.files);
	});
});
