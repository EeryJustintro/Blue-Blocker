// X periodically reshapes its GraphQL responses. In late 2025 / 2026 it moved most
// timeline and user objects from camelCase + a fat `legacy` object to snake_case with
// flatter fields (`verification`, `relationship_counts`, `__typename` discriminators).
//
// Rather than rewrite every consumer, everything below maps the new shape onto the
// shape the rest of the extension already understands, and accepts both spellings.
// All of these helpers are idempotent and only ever fill in missing values.

/** Fill in the fields the blocking logic reads from a user object (new schema -> old schema). */
export function normalizeUser<T>(user: T): T {
	const u = user as any;
	if (!u || typeof u !== 'object') {
		return user;
	}

	// `legacy` used to hold most fields. it is now almost empty, but a lot of code reads from it.
	if (u.legacy === undefined || u.legacy === null) {
		u.legacy = {};
	}
	const legacy = u.legacy;

	// blue checkmark + gold (business) checkmark moved into `verification`.
	// note `is_blue_verified` must be OR'd: callers may already have set it to false.
	const verification = u.verification;
	if (verification && typeof verification === 'object') {
		u.is_blue_verified = Boolean(u.is_blue_verified || verification.is_blue_verified);
		if (!legacy.verified_type && verification.verified_type) {
			legacy.verified_type = verification.verified_type;
		}
	}

	// follower count moved to `relationship_counts.followers`
	const followers = u.relationship_counts?.followers;
	if (legacy.followers_count === undefined && typeof followers === 'number') {
		legacy.followers_count = followers;
	}

	// affiliate badge moved to `identity_profile_labels_highlighted_label` (snake_case keys)
	const labelType = u.identity_profile_labels_highlighted_label?.label?.user_label_type;
	if (labelType && !u.affiliates_highlighted_label?.label?.userLabelType) {
		u.affiliates_highlighted_label = { label: { userLabelType: labelType } };
	}

	return user;
}

/** Normalize one timeline item: `{ __typename, client_event_info, content }` -> camelCase aliases. */
export function normalizeItem(item: any): void {
	if (!item || typeof item !== 'object') {
		return;
	}
	if (item.itemContent === undefined && item.content && typeof item.content === 'object') {
		item.itemContent = item.content;
	}
	if (item.clientEventInfo === undefined && item.client_event_info !== undefined) {
		item.clientEventInfo = item.client_event_info;
	}
	const ic = item.itemContent;
	if (ic && typeof ic === 'object') {
		if (ic.itemType === undefined && ic.__typename !== undefined) {
			ic.itemType = ic.__typename;
		}
		if (ic.promotedMetadata === undefined && ic.promoted_metadata !== undefined) {
			ic.promotedMetadata = ic.promoted_metadata;
		}
	}
	const cei = item.clientEventInfo;
	if (cei && typeof cei === 'object') {
		// details.timelinesDetails.injectionType <- details.timelines_details.injection_type
		const details = cei.details;
		if (details && details.timelinesDetails === undefined && details.timelines_details) {
			details.timelinesDetails = {
				injectionType: details.timelines_details.injection_type,
				...details.timelines_details,
			};
		}
	}
}

/** Normalize a single timeline entry (`content` is either an item, a module, or a cursor). */
export function normalizeEntry(entry: any): void {
	const c = entry?.content;
	if (!c || typeof c !== 'object') {
		return;
	}
	if (c.entryType === undefined && c.__typename !== undefined) {
		c.entryType = c.__typename;
	}
	normalizeItem(c);
	if (Array.isArray(c.items)) {
		for (const moduleItem of c.items) {
			normalizeItem(moduleItem?.item);
		}
	}
}

/** Normalize an `instructions` array in place. */
export function normalizeInstructions(instructions: any[]): void {
	for (const instruction of instructions) {
		if (!instruction || typeof instruction !== 'object') {
			continue;
		}
		if (instruction.type === undefined && instruction.__typename !== undefined) {
			instruction.type = instruction.__typename;
		}
		if (instruction.moduleItems === undefined && instruction.module_items !== undefined) {
			instruction.moduleItems = instruction.module_items;
		}
		if (Array.isArray(instruction.entries)) {
			for (const entry of instruction.entries) {
				normalizeEntry(entry);
			}
		}
		if (Array.isArray(instruction.moduleItems)) {
			for (const moduleItem of instruction.moduleItems) {
				normalizeItem(moduleItem?.item);
			}
		}
	}
}

/**
 * Find the `instructions` array in a response body.
 * Known paths are tried first; if X has renamed something in between, fall back to a
 * shallow breadth-first search for the first `instructions` array.
 */
export function findInstructions(body: any, paths: string[][]): any[] | undefined {
	for (const path of paths ?? []) {
		let ptr = body;
		for (const key of path) {
			ptr = ptr?.[key];
		}
		if (Array.isArray(ptr)) {
			return ptr;
		}
	}

	// never descend into arrays: instructions sit within the first few object levels
	const queue: { node: any; depth: number }[] = [{ node: body, depth: 0 }];
	while (queue.length > 0) {
		const { node, depth } = queue.shift()!;
		if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 6) {
			continue;
		}
		if (Array.isArray(node.instructions)) {
			return node.instructions;
		}
		for (const value of Object.values(node)) {
			queue.push({ node: value, depth: depth + 1 });
		}
	}
	return undefined;
}
