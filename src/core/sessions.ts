// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

import * as fs from 'fs';
import * as path from 'path';
import { continuesFrom, ResumePoint, scanSessionDeltas } from './deltaScan';
import { readValue, scanHeader } from './headerScan';
import { normalisePermissionLevel } from './permissions';
import type { OpenTurn } from './sessionLive';
import { readSelectedModel, SelectedModel } from './sessionModel';

// session files are jsonl — a kind:0 snapshot then patch records. the snapshot goes
// stale immediately, so titles and counts come from the patch log first and the header
// second. vs code folds the log back into a new snapshot once it passes 1024 entries, so
// the header of a long chat holds everything that happened before that
// last-activity is the file mtime, which stays right regardless of format churn

export type ActivityState = 'active' | 'recent' | 'idle';

export type TitleSource =
	| 'deltaTitle'
	| 'headerTitle'
	| 'firstRequest'
	| 'inputText'
	| 'fallback';

export interface ChatSessionInfo {
	sessionId: string;
	title: string;
	// the same title before it is cut to the row, which is what vs code's own tab shows
	fullTitle: string;
	titleSource: TitleSource;
	createdAt: number;
	lastActivityAt: number;
	requestCount: number;
	// no requests and no title — opened but never used
	isEmpty: boolean;
	// what the next request in this session will run as, not what past ones ran as — the
	// per-request level sits past the delta scan's prefix cap and is not worth the read
	permissionLevel: string;
	// what the model picker is set to, and how big that model's window is. absent when
	// the file never named one
	model?: SelectedModel;
	// the newest prompt size the file reports, absent when the provider does not report
	// one or the file is too big to have read it here — the live tracker covers that case
	promptTokens?: number;
	filePath: string;
	fileSize: number;
	parseError?: string;
}

export interface ActivityThresholds {
	// below this age (ms) a session counts as actively responding
	activeMs: number;
	// below this age (ms) a session counts as recently touched
	recentMs: number;
}

export const DEFAULT_THRESHOLDS: ActivityThresholds = {
	activeMs: 45_000,
	recentMs: 10 * 60_000
};

const HEADER_PREFIX_BYTES = 512 * 1024;

interface FirstLineResult {
	text: string;
	// a newline never turned up inside the byte cap — the line is longer than we read,
	// not merely short. readSession uses this to tell a forked session's giant header
	// apart from one that is just malformed
	truncated: boolean;
}

async function probeFirstLine(filePath: string, maxBytes: number): Promise<FirstLineResult> {
	const handle = await fs.promises.open(filePath, 'r');
	try {
		const chunkSize = 64 * 1024;
		const buffer = Buffer.alloc(chunkSize);
		let collected = '';
		let position = 0;

		while (position < maxBytes) {
			const { bytesRead } = await handle.read(buffer, 0, chunkSize, position);
			if (bytesRead === 0) {
				return { text: collected, truncated: false };
			}
			const text = buffer.subarray(0, bytesRead).toString('utf8');
			const newlineIndex = text.indexOf('\n');
			if (newlineIndex !== -1) {
				return { text: collected + text.slice(0, newlineIndex), truncated: false };
			}
			collected += text;
			position += bytesRead;
		}
		return { text: collected, truncated: true };
	} finally {
		await handle.close();
	}
}

interface HeaderFields {
	sessionId?: string;
	customTitle?: string;
	firstRequestText?: string;
	createdAt: number;
	requestCount: number;
	permissionLevel?: string;
	model?: SelectedModel;
	// the newest prompt size among the requests the header holds
	promptTokens?: number;
	parseError?: string;
}

function firstRequestText(header: any): string | undefined {
	const requests = header?.requests;
	if (!Array.isArray(requests)) {
		return undefined;
	}
	for (const request of requests) {
		const text: unknown = request?.message?.text;
		if (typeof text === 'string' && text.trim()) {
			return text.trim();
		}
	}
	return undefined;
}

function lastPromptTokens(requests: any): number | undefined {
	if (!Array.isArray(requests)) {
		return undefined;
	}
	for (let i = requests.length - 1; i >= 0; i--) {
		const tokens = requests[i]?.promptTokens;
		if (typeof tokens === 'number') {
			return tokens;
		}
	}
	return undefined;
}

function firstLineOf(value: string, limit = 80): string {
	const line = value.split(/\r?\n/, 1)[0]!.trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function parseSessionHeader(line: string): HeaderFields {
	try {
		const record = JSON.parse(line);
		const header = record?.v;
		if (record?.kind !== 0 || !header) {
			throw new Error(`expected a kind:0 header record, got kind:${record?.kind}`);
		}
		const custom = typeof header.customTitle === 'string' ? header.customTitle.trim() : '';
		return {
			sessionId: typeof header.sessionId === 'string' ? header.sessionId : undefined,
			customTitle: custom || undefined,
			firstRequestText: firstRequestText(header),
			createdAt: typeof header.creationDate === 'number' ? header.creationDate : 0,
			requestCount: Array.isArray(header.requests) ? header.requests.length : 0,
			permissionLevel: normalisePermissionLevel(header.inputState?.permissionLevel),
			model: readSelectedModel(header.inputState?.selectedModel),
			promptTokens: lastPromptTokens(header.requests)
		};
	} catch (error) {
		return {
			createdAt: 0,
			requestCount: 0,
			parseError: error instanceof Error ? error.message : String(error)
		};
	}
}

// how far into a header's values it is worth reading for each field
const MAX_FIELD_BYTES = 64 * 1024;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
// the title only wants the first thing asked, so the search for it stops early
const TITLE_REQUESTS = 5;

// vs code writes a fork, and rewrites a long chat, as one giant kind:0 line. the strict
// parse above always throws on it once the header outgrows the prefix cap, and a session
// with zero requests and no title is exactly what listSessions treats as opened-but-never-
// used — so the line is walked instead, and only the values wanted are read out of it
async function scanOversizedHeader(filePath: string): Promise<HeaderFields> {
	const scan = await scanHeader(filePath);
	const handle = await fs.promises.open(filePath, 'r');
	try {
		const title = await readValue(handle, scan.customTitle, MAX_FIELD_BYTES);
		const customTitle = typeof title === 'string' ? title.trim() || undefined : undefined;
		const sessionId = await readValue(handle, scan.sessionId, MAX_FIELD_BYTES);
		const createdAt = await readValue(handle, scan.creationDate, MAX_FIELD_BYTES);

		let firstRequest: string | undefined;
		for (const request of scan.requests.slice(0, TITLE_REQUESTS)) {
			const text = await readValue(handle, request.text, MAX_TEXT_BYTES);
			if (typeof text === 'string' && text.trim()) {
				firstRequest = text.trim();
				break;
			}
		}

		// past the ceiling the newest requests were never reached, so any size is an old one
		let promptTokens: number | undefined;
		for (let i = scan.requests.length - 1; scan.complete && promptTokens === undefined && i >= 0; i--) {
			const tokens = await readValue(handle, scan.requests[i]!.promptTokens, MAX_FIELD_BYTES);
			promptTokens = typeof tokens === 'number' ? tokens : undefined;
		}

		const count = scan.requests.length;
		let parseError: string | undefined;
		if (!customTitle && count === 0) {
			parseError = 'oversized header carried neither a recognisable title nor a countable request';
		} else if (!scan.complete) {
			// the row will still show up — count is a lower bound the moment any request has
			// started — but it is worth a log line rather than a number quietly under-reporting
			parseError = `oversized header — request count stopped at the scan cap, ${count} counted so far`;
		}

		return {
			sessionId: typeof sessionId === 'string' ? sessionId : undefined,
			customTitle,
			firstRequestText: firstRequest,
			createdAt: typeof createdAt === 'number' ? createdAt : 0,
			requestCount: count,
			permissionLevel: normalisePermissionLevel(await readValue(handle, scan.permissionLevel, MAX_FIELD_BYTES)),
			model: readSelectedModel(await readValue(handle, scan.selectedModel, MAX_STATE_BYTES)),
			promptTokens,
			parseError
		};
	} finally {
		await handle.close();
	}
}

// a store of several hundred sessions used to fan out over every file at once, each
// holding its own read buffer and its own decode. bounding it keeps peak memory flat in
// the size of the store rather than linear in it
const SCAN_CONCURRENCY = 8;

async function mapBounded<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		for (let index = next++; index < items.length; index = next++) {
			results[index] = await run(items[index]!);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

interface CacheEntry {
	mtimeMs: number;
	size: number;
	info: ChatSessionInfo;
	header: HeaderFields;
	resume: ResumePoint;
}

// one whose size and mtime both still match the last read cannot have changed, and one
// that has only grown needs only its new bytes read. without this every refresh re-read
// every session in the store, and during an active chat the watcher asks for a refresh on
// every append
const cache = new Map<string, CacheEntry>();

async function readHeader(filePath: string): Promise<HeaderFields> {
	const { text, truncated } = await probeFirstLine(filePath, HEADER_PREFIX_BYTES);
	const header = parseSessionHeader(text);
	return header.parseError && truncated ? scanOversizedHeader(filePath) : header;
}

// reads one session file, preferring patch-log values over the stale header
export async function readSession(filePath: string): Promise<ChatSessionInfo> {
	// the stat comes first and alone: on a hit it is the entire cost of the call
	const stat = await fs.promises.stat(filePath);
	const cached = cache.get(filePath);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return cached.info;
	}

	const fallbackId = path.basename(filePath).replace(/\.jsonl$/, '');
	// vs code rewriting the file shows as a shorter one, or as different bytes where the
	// last read stopped, and then nothing carried over still holds
	const carried = cached && stat.size > cached.size && await continuesFrom(filePath, cached.resume)
		? cached
		: undefined;
	const header = carried?.header ?? await readHeader(filePath);
	const deltas = await scanSessionDeltas(filePath, undefined, carried?.resume);

	const requestCount = header.requestCount + deltas.appendedRequests;

	let named: string;
	let titleSource: TitleSource;
	if (deltas.customTitle) {
		named = deltas.customTitle;
		titleSource = 'deltaTitle';
	} else if (header.customTitle) {
		named = header.customTitle;
		titleSource = 'headerTitle';
	} else if (header.firstRequestText) {
		named = header.firstRequestText;
		titleSource = 'firstRequest';
	} else if (deltas.firstInputText) {
		named = deltas.firstInputText;
		titleSource = 'inputText';
	} else {
		named = fallbackId;
		titleSource = 'fallback';
	}

	const info: ChatSessionInfo = {
		sessionId: header.sessionId ?? fallbackId,
		title: firstLineOf(named),
		fullTitle: firstLineOf(named, Infinity),
		titleSource,
		createdAt: header.createdAt,
		lastActivityAt: stat.mtimeMs,
		requestCount,
		isEmpty: requestCount === 0 && titleSource === 'fallback',
		// unlike the title, the header value here is live at creation and only goes stale
		// once the picker moves, which is exactly what the delta carries
		permissionLevel: deltas.permissionLevel ?? header.permissionLevel ?? 'default',
		// same bargain, one field over
		model: deltas.model ?? header.model,
		// a truncated scan read the *start* of a long file, so its newest prompt size is
		// an old one. an old context reading is worse than none: it would say a chat is
		// a tenth full when it is nearly out of room
		promptTokens: deltas.truncated ? undefined : deltas.promptTokens ?? header.promptTokens,
		filePath,
		fileSize: stat.size,
		parseError: header.parseError
	};

	cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, info, header, resume: deltas.resume });
	return info;
}

export interface ListOptions {
	// drop sessions opened but never used — the native list hides these too
	includeEmpty?: boolean;
	// a session that came back with parseError set, whether or not it ended up empty —
	// the only route this ever had to the log, since a swallowed exception here used to
	// mean a file just quietly never appeared
	onParseError?: (info: { filePath: string; fileSize: number; parseError: string }) => void;
}

// every *.jsonl session in a directory, newest activity first
export async function listSessions(directory: string, options: ListOptions = {}): Promise<ChatSessionInfo[]> {
	let entries: string[];
	try {
		entries = await fs.promises.readdir(directory);
	} catch {
		return [];
	}

	const paths = entries
		.filter(name => name.endsWith('.jsonl'))
		.map(name => path.join(directory, name));

	// a session deleted from under us would otherwise keep its metadata for as long as
	// the window lives, and the pane can be open for days
	const present = new Set(paths);
	// derived through join so it is normalised the same way the keys are, and taken from
	// the directory rather than the listing so an emptied one still gets swept
	const owned = path.dirname(path.join(directory, 'x.jsonl'));
	for (const key of cache.keys()) {
		if (path.dirname(key) === owned && !present.has(key)) {
			cache.delete(key);
		}
	}

	const sessions = await mapBounded(paths, SCAN_CONCURRENCY, async (file): Promise<ChatSessionInfo | undefined> => {
		try {
			return await readSession(file);
		} catch {
			return undefined;
		}
	});

	if (options.onParseError) {
		for (const session of sessions) {
			if (session?.parseError) {
				options.onParseError({
					filePath: session.filePath,
					fileSize: session.fileSize,
					parseError: session.parseError
				});
			}
		}
	}

	return sessions
		.filter((session): session is ChatSessionInfo => session !== undefined)
		.filter(session => options.includeEmpty || !session.isEmpty)
		.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

export function activityStateOf(
	session: ChatSessionInfo,
	now: number,
	thresholds: ActivityThresholds = DEFAULT_THRESHOLDS
): ActivityState {
	const age = now - session.lastActivityAt;
	if (age <= thresholds.activeMs) {
		return 'active';
	}
	if (age <= thresholds.recentMs) {
		return 'recent';
	}
	return 'idle';
}

// a chat parked on a confirmation writes nothing while it waits, and it waits longest when
// you have walked away, so it outlasts a turn that has merely gone quiet. not for ever:
// a window closed mid-confirmation leaves the same file behind
const WAITING_MS = 12 * 60 * 60_000;

// the open turn a row may still show. past its window it was abandoned, not in flight
export function liveTurn(
	open: OpenTurn | undefined,
	age: number,
	thresholds: ActivityThresholds = DEFAULT_THRESHOLDS
): OpenTurn | undefined {
	const limit = open === 'waiting' ? Math.max(thresholds.recentMs, WAITING_MS) : thresholds.recentMs;
	return age <= limit ? open : undefined;
}

export type SortKey = 'activity' | 'created';

// newest first either way. createdAt is the header's creationDate, which was populated
// on all 23 real sessions here — but a zero would sort to the bottom and look like a
// parse failure, so it falls back to the mtime
export function compareSessions<T extends { createdAt: number; lastActivityAt: number }>(
	sortBy: SortKey
): (a: T, b: T) => number {
	if (sortBy === 'created') {
		return (a, b) => (b.createdAt || b.lastActivityAt) - (a.createdAt || a.lastActivityAt);
	}
	return (a, b) => b.lastActivityAt - a.lastActivityAt;
}
