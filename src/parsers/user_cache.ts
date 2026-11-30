// x.com sometimes sends stub user objects: just { __typename, id, rest_id, core: { screen_name } },
// with no display name, verification or follower data. A stub can't be judged on its own, but the
// hydrated copy of the same user is usually delivered somewhere else, either elsewhere in the same
// response or in an earlier one. This keeps a bounded in-memory index of hydrated users so stubs can
// be filled back in, and counts how often that works so the console shows what is going on.

import { normalizeUser } from './normalize';

const MaxCachedUsers = 4000;
const hydrated: Map<string, any> = new Map();

export const stubStats = {
	seen: 0,
	resolved: 0,
	unresolved: 0,
	// only key names, never user data
	samples: [] as string[],
};

export function resetStubStats() {
	stubStats.seen = 0;
	stubStats.resolved = 0;
	stubStats.unresolved = 0;
	stubStats.samples.length = 0;
}

function hasName(user: any): boolean {
	return Boolean(user?.core?.name || user?.legacy?.name);
}

export function isStubUser(user: any): boolean {
	return Boolean(user) && typeof user === 'object' && !hasName(user);
}

function remember(user: any) {
	const id = String(user.rest_id);
	// re-insert so the most recently seen entries are evicted last
	hydrated.delete(id);
	hydrated.set(id, user);
	if (hydrated.size > MaxCachedUsers) {
		const oldest = hydrated.keys().next().value;
		if (oldest !== undefined) {
			hydrated.delete(oldest);
		}
	}
}

/** Index every hydrated (named) user found anywhere in a response body. */
export function indexUsers(body: any): number {
	const stack: any[] = [body];
	let visited = 0;
	let indexed = 0;
	// iterative and capped: responses can be large and deeply nested
	while (stack.length > 0 && visited < 250000) {
		const node = stack.pop();
		visited++;
		if (Array.isArray(node)) {
			for (const value of node) {
				if (value && typeof value === 'object') {
					stack.push(value);
				}
			}
		} else if (node && typeof node === 'object') {
			if (node.__typename === 'User' && node.rest_id !== undefined && hasName(node)) {
				remember(node);
				indexed++;
			}
			for (const value of Object.values(node)) {
				if (value && typeof value === 'object') {
					stack.push(value);
				}
			}
		}
	}
	return indexed;
}

/**
 * Make `user` usable. Returns true if it already was, or if a hydrated copy filled it in;
 * false if it is a stub nothing can be resolved for.
 */
export function resolveStubUser(user: any): boolean {
	if (!isStubUser(user)) {
		return true;
	}
	stubStats.seen++;
	const cached = user.rest_id !== undefined ? hydrated.get(String(user.rest_id)) : undefined;
	if (cached && cached !== user) {
		// the stub's own fields (id, screen_name) are kept; everything it lacks comes from the copy.
		// by now earlier code may have defaulted `legacy` to {} and is_blue_verified to false on the
		// stub, so those two can't use a plain "only if missing" rule.
		for (const [key, value] of Object.entries(cached)) {
			if (key === 'core') {
				user.core = { ...(value as object), ...(user.core ?? {}) };
			} else if (key === 'legacy') {
				user.legacy = { ...(value as object), ...(user.legacy ?? {}) };
			} else if (key === 'is_blue_verified') {
				user.is_blue_verified = Boolean(user.is_blue_verified || value);
			} else if (key === 'promoted_tweet' || key === 'used_blue') {
				// per-tweet flags, never carry them over from another tweet
			} else if (user[key] === undefined) {
				user[key] = value;
			}
		}
		normalizeUser(user);
		if (!isStubUser(user)) {
			stubStats.resolved++;
			return true;
		}
	}
	stubStats.unresolved++;
	if (stubStats.samples.length < 3) {
		stubStats.samples.push(
			`keys=[${Object.keys(user ?? {}).join(',')}] core=[${Object.keys(user?.core ?? {}).join(',')}]`,
		);
	}
	return false;
}
