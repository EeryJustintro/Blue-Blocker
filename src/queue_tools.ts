// export / import / clear for the block queue. shared by the popup and the queue page, so both
// behave the same (the popup matters because mobile browsers can't open the queue page)

import { api, logstr } from './constants';
import { AddUserToQueue, ClearQueue, WholeQueue } from './background/db';

// writes the whole queue to a json file the browser downloads. returns how many users were in it
export async function ExportQueue(): Promise<number> {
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
		return 0;
	}
	const url = URL.createObjectURL(
		new Blob([JSON.stringify(users, null, '\t')], { type: 'application/json' }),
	);
	const a = document.createElement('a');
	a.href = url;
	a.download = 'BlueBlockerQueue.json';
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 30e3);
	return users.length;
}

export interface ImportResult {
	loaded: number;
	failures: number;
	safelisted: number;
}

// queues every valid user in a json array. bad entries are counted and skipped, not fatal.
// throws if the text is not a json array at all
export async function ImportQueue(payload: string): Promise<ImportResult> {
	const userList = JSON.parse(payload);
	if (!Array.isArray(userList)) {
		throw new Error('file must contain a json array of users');
	}
	const items = await api.storage.sync.get({ unblocked: {} });
	const safelist = items.unblocked as { [k: string]: string | null };
	const result: ImportResult = { loaded: 0, failures: 0, safelisted: 0 };
	for (const user of userList as BlockUser[]) {
		// explicitly check that all fields are populated
		if (
			user?.user_id === undefined ||
			user?.user?.name === undefined ||
			user?.user?.screen_name === undefined ||
			user?.reason === undefined
		) {
			console.error(logstr, 'user object could not be processed:', user);
			result.failures++;
			continue;
		}
		if (safelist.hasOwnProperty(user.user_id)) {
			result.safelisted++;
			continue;
		}
		try {
			await AddUserToQueue(user);
			result.loaded++;
		} catch (e) {
			console.error(logstr, 'could not queue user:', user, e);
			result.failures++;
		}
	}
	console.log(logstr, 'imported queue:', result);
	return result;
}

export { ClearQueue };
