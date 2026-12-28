// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// the categories, their order and which chat is in which, in a form two machines can
// merge. settings sync hands a key over whole, and when both sides have changed it the
// remote copy replaces the local one, so every entry carries the time it last changed
// and each machine keeps its own copy to merge the incoming one into. no vscode here

export interface CategoryRecord {
	at: number;
	name?: string;
	colour?: string;
	// kept, not removed, or the other machine's copy would bring the category back
	deleted?: true;
}

export interface ChatRecord {
	at: number;
	// null is "taken out of its category", which has to travel like any other choice
	categoryId: string | null;
}

export interface CategoryDoc {
	categories: Record<string, CategoryRecord>;
	order: { at: number; ids: string[] };
	chats: Record<string, ChatRecord>;
}

// the same content gives the same string however its keys were inserted
export function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
		? Object.fromEntries(Object.keys(entry).sort().map(key => [key, (entry as Record<string, unknown>)[key]]))
		: entry) ?? '';
}

// later than now and later than what it replaces, so a fast clock on the other machine
// cannot make a change made here lose to the thing it changed
export function stamp(previous = 0): number {
	return Math.max(Date.now(), previous + 1);
}

// newest wins. a tie only happens between entries from before there were times, and is
// settled by content so both machines land on the same answer
function wins<T>(a: T & { at: number }, b: T & { at: number }): boolean {
	return a.at !== b.at ? a.at > b.at : canonical(a) >= canonical(b);
}

function mergeRecords<T extends { at: number }>(a: Record<string, T> = {}, b: Record<string, T> = {}): Record<string, T> {
	const merged: Record<string, T> = { ...a };
	for (const [id, entry] of Object.entries(b)) {
		const mine = merged[id];
		if (!mine || !wins<T>(mine, entry)) {
			merged[id] = entry;
		}
	}
	return merged;
}

export function mergeDocs(a?: CategoryDoc, b?: CategoryDoc): CategoryDoc {
	const none = { at: 0, ids: [] as string[] };
	const [left, right] = [a?.order ?? none, b?.order ?? none];
	const [first, second] = wins(left, right) ? [left, right] : [right, left];
	return {
		categories: mergeRecords(a?.categories, b?.categories),
		// the newer order, then whatever only the other one knew about
		order: { at: first.at, ids: [...new Set([...first.ids, ...second.ids])] },
		chats: mergeRecords(a?.chats, b?.chats)
	};
}
