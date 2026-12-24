// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

import * as fs from 'fs';
import { HeaderRequest, HeaderScan, readValue, scanHeader } from './headerScan';
import { redact } from './subtitleText';

// the parts of a session worth feeding a model: the last request/response pair, which
// says where the session is now, and the opening messages, which say what it set out to do
//
// history vs code has folded back into the header line is read from there, for whatever
// the appends don't cover. in the appends
// the last request is not at the end of the file. response parts stream in as separate records *after*
// the request that owns them, so measured across 45 real sessions the last whole-request
// append sat between 5 kb and 4.1 mb before eof. reading the tail finds responses with no
// message attached.
//
// so: one forward pass that decodes only the head of each line and remembers byte offsets,
// then a second targeted read of the few records worth parsing. one response record hit
// 431 kb in the wild, which is why nothing here parses a line it hasn't chosen first.

const CHUNK_BYTES = 256 * 1024;
// enough to cover {"kind":2,"k":["requests",123,"response"] with room to spare
const HEAD_BYTES = 256;
const DEFAULT_MAX_SCAN_BYTES = 64 * 1024 * 1024;

// trailing records to keep offsets for — enough to walk back past system-initiated
// requests, and one response can span 48 records so the offset list stays generous
// offsets cost 16 bytes each; parsing is what's expensive, and that's budgeted below
const KEEP_REQUESTS = 10;
const KEEP_RESPONSES = 64;

// ceilings on what the second pass actually parses
const PARSE_BUDGET_BYTES = 2 * 1024 * 1024;
const PARSE_RECORD_LIMIT = 24;

const MAX_USER_CHARS = 700;
const MAX_ASSISTANT_CHARS = 900;
const MAX_ACTIVITY_ITEMS = 5;
const MAX_ACTIVITY_CHARS = 120;

export interface LastExchange {
	// -1 when no response record was found, which is a session that hasn't answered yet
	requestIndex: number;
	userText?: string;
	// true when the last request was a terminal notification rather than something typed
	systemInitiated?: boolean;
	assistantText?: string;
	// trailing tool invocations, oldest first — what the session was doing
	activity: string[];
	// a chat parked on a confirmation is waiting for the user, which is worth a subtitle
	pendingConfirmation?: string;
	// the file is over the byte cap and only its end was read
	truncated: boolean;
	bytesScanned: number;
}

interface Span {
	start: number;
	length: number;
	// elements of one request's response inside the header line, rather than a record
	parts?: { start: number; length: number }[];
}

const RECORD_HEAD = /^\{"kind":(\d+),"k":\[([^\]]*)\]/;
const RESPONSE_PATH = /^"requests",(\d+),"response"$/;

// the retry button and the slash commands write real request records carrying no intent
// at all, and across 23 real sessions '@agent Try Again' was the newest request in eight
// of them — walk past these to whatever the user actually asked
// bare acknowledgements are the same problem wearing a friendlier face: 'cool' is a real
// message that tells a status prompt nothing, and it was the last word in two sessions
const BOILERPLATE = /^(@agent\b|\/(compact|clear|help|new)\b|(continue|try again|go on|proceed|carry on|yes|yep|yeah|ok|okay|k|go|cool|nice|great|good|thanks|thanx|cheers|ta|perfect|sweet|awesome|excellent|brilliant|lovely|sure|done)\b[.!?]?$|(omg\s+)?(yes|yeah|yep|ok|okay)\b[\s,]*(please|do it|go ahead|proceed|carry on)\b[.!]?$)/i;

// terminal notifications arrive as ordinary requests — isSystemInitiated is set on some
// of them and not others, so the text is what has to be trusted
const TERMINAL_NOTIFICATION = /^\[Terminal[^\]]*notification:/i;

function substantive(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.length > 2
		&& !BOILERPLATE.test(trimmed)
		&& !TERMINAL_NOTIFICATION.test(trimmed);
}

interface Offsets {
	requests: Span[];
	// the other end of the file — what the session was originally asked to do
	opening: Span[];
	responses: Span[];
	// the index below, kept because the newest request is often a terminal notification
	// that was never answered — its response says nothing a subtitle can use
	previous: Span[];
	responseIndex: number;
	truncated: boolean;
	bytesScanned: number;
}

interface ScanOptions {
	maxScanBytes: number;
	// stop once this many request appends have gone by. reaching the fifth request can
	// mean walking 98.5% of a file, because response records sit between them — but it
	// can also mean 0.1%, and an opening read has no reason to pay for the rest
	stopAfterRequests?: number;
	// spend the byte cap on the end of the file rather than the start
	fromEnd?: boolean;
}

// pass one — classify every line from its first few bytes, keep offsets, parse nothing
async function scanOffsets(filePath: string, options: ScanOptions): Promise<Offsets> {
	const maxScanBytes = options.maxScanBytes;
	const stopAfter = options.stopAfterRequests ?? Infinity;
	let seenRequests = 0;
	const found: Offsets = {
		requests: [],
		opening: [],
		responses: [],
		previous: [],
		responseIndex: -1,
		truncated: false,
		bytesScanned: 0
	};

	const consider = (head: Buffer, start: number, length: number): void => {
		const match = RECORD_HEAD.exec(head.toString('utf8'));
		if (!match) {
			return;
		}
		const kind = match[1];
		const rawPath = match[2]!;

		if (kind === '2' && rawPath === '"requests"') {
			seenRequests++;
			// only an opening read wants these, and it always sets a stop — a full scan
			// would otherwise accumulate a span for every request in the session
			if (found.opening.length < stopAfter && stopAfter !== Infinity) {
				found.opening.push({ start, length });
			}
			found.requests.push({ start, length });
			if (found.requests.length > KEEP_REQUESTS) {
				found.requests.shift();
			}
			return;
		}

		const response = kind === '2' ? RESPONSE_PATH.exec(rawPath) : null;
		if (!response) {
			return;
		}
		// index off a response path only. a request that exists but hasn't been answered
		// contributes nothing to a subtitle, and clearing on it would throw away the last
		// thing the session actually said
		const index = Number(response[1]);
		if (index > found.responseIndex) {
			found.responseIndex = index;
			found.previous = found.responses;
			found.responses = [];
		}
		if (index === found.responseIndex) {
			found.responses.push({ start, length });
			if (found.responses.length > KEEP_RESPONSES) {
				found.responses.shift();
			}
		}
	};

	const handle = await fs.promises.open(filePath, 'r');
	try {
		const buffer = Buffer.alloc(CHUNK_BYTES);
		const from = options.fromEnd ? Math.max(0, (await handle.stat()).size - maxScanBytes) : 0;
		// a tail read runs to the end of the file, however far that has moved by then
		const limit = options.fromEnd ? Infinity : maxScanBytes;
		// starting one byte early means a record beginning exactly at 'from' is kept, and
		// anything else is the back half of a line and is dropped
		let position = from > 0 ? from - 1 : 0;
		let partial = from > 0;
		let lineStart = position;
		let head: Buffer = Buffer.alloc(0);
		let enough = false;

		while (position < limit && !enough) {
			const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
			if (bytesRead === 0) {
				break;
			}
			const chunk = buffer.subarray(0, bytesRead);
			const chunkStart = position;
			let cursor = 0;

			while (cursor < bytesRead) {
				const newline = chunk.indexOf(0x0A, cursor);
				const end = newline === -1 ? bytesRead : newline;
				if (head.length < HEAD_BYTES) {
					const take = Math.min(end, cursor + HEAD_BYTES - head.length);
					head = Buffer.concat([head, chunk.subarray(cursor, take)]);
				}
				if (newline === -1) {
					break;
				}
				if (!partial) {
					consider(head, lineStart, chunkStart + newline - lineStart);
				}
				partial = false;
				head = Buffer.alloc(0);
				lineStart = chunkStart + newline + 1;
				cursor = newline + 1;
				if (seenRequests >= stopAfter) {
					enough = true;
					break;
				}
			}

			position = enough ? chunkStart + cursor : position + bytesRead;
		}

		found.bytesScanned = position - from;
		found.truncated = from > 0 || position >= limit;
		if (position < limit && head.length && !enough && !partial) {
			// a file still being written doesn't end in a newline
			consider(head, lineStart, position - lineStart);
		}
	} finally {
		await handle.close();
	}

	return found;
}

// the trailing parts of a header response, newest kept, as though they were one record
async function readParts(handle: fs.promises.FileHandle, parts: Span[]): Promise<any> {
	const values: unknown[] = [];
	let budget = PARSE_BUDGET_BYTES;
	let proseChars = 0;
	for (let i = parts.length - 1; i >= 0 && budget > 0 && proseChars < MAX_ASSISTANT_CHARS; i--) {
		const part: any = await readValue(handle, parts[i], budget);
		if (part === undefined) {
			continue; // bigger than what is left to spend, usually a tool's output
		}
		budget -= parts[i]!.length;
		if (!part?.kind && typeof part?.value === 'string') {
			proseChars += part.value.length;
		}
		values.unshift(part);
	}
	return { v: values };
}

async function readSpan(handle: fs.promises.FileHandle, span: Span): Promise<any> {
	if (span.parts) {
		return readParts(handle, span.parts);
	}
	const buffer = Buffer.alloc(span.length);
	await handle.read(buffer, 0, span.length, span.start);
	try {
		return JSON.parse(buffer.toString('utf8'));
	} catch {
		return undefined;
	}
}

// secrets are masked here as well as on the finished prompt. stripping markdown eats the
// underscore in a token's prefix, and cutting text to length can drop the name or the
// header that marks what is left as a secret
function plain(markdown: string): string {
	return redact(markdown)
		.replace(/```[\s\S]*?```/g, ' ')
		// keep the link text, drop the command: uri behind it
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/[*_`>#]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

// keeps both ends — a pasted terminal dump buries the actual ask in the middle
function clamp(value: string, limit: number): string {
	const text = redact(value).replace(/\s+/g, ' ').trim();
	if (text.length <= limit) {
		return text;
	}
	const head = Math.ceil(limit * 0.6);
	return `${text.slice(0, head)} … ${text.slice(text.length - (limit - head))}`;
}

// the latest thing said is the current state, so this drops the front
function clampTail(value: string, limit: number): string {
	const text = redact(value).replace(/\s+/g, ' ').trim();
	return text.length <= limit ? text : `… ${text.slice(text.length - limit)}`;
}

interface Harvest {
	prose: string[];
	activity: string[];
	confirmation?: string;
}

// an agent turn repeats itself — 'Read , lines 1317 to 1600' five times running, or the
// same retry notice — and the last five of that tell you nothing
function pushActivity(into: Harvest, raw: string): void {
	// a file-link label can be empty, leaving 'Read ,' behind once the uri is stripped
	const text = plain(raw).replace(/^(\w+)\s*[,.]\s*/, '$1 ').trim();
	if (text.length < 4 || text === into.activity[into.activity.length - 1]) {
		return;
	}
	into.activity.push(clamp(text, MAX_ACTIVITY_CHARS));
}

function harvestPart(part: any, into: Harvest): void {
	if (!part || typeof part !== 'object') {
		return;
	}

	// assistant prose serialises as a bare MarkdownString — no kind discriminator at all
	if (!part.kind && typeof part.value === 'string') {
		const text = plain(part.value);
		if (text) {
			into.prose.push(text);
		}
		return;
	}

	if (part.kind === 'confirmation') {
		const title = typeof part.title === 'string' ? part.title : '';
		const message = typeof part.message?.value === 'string' ? plain(part.message.value) : '';
		const text = [title, message].filter(Boolean).join(' — ');
		if (text) {
			into.confirmation = clamp(text, 220);
		}
		return;
	}

	if (part.kind === 'toolInvocationSerialized') {
		const label = part.pastTenseMessage?.value ?? part.invocationMessage?.value;
		if (typeof label === 'string') {
			pushActivity(into, label);
		}
		return;
	}

	if (part.kind === 'progressTaskSerialized' && typeof part.content?.value === 'string') {
		pushActivity(into, part.content.value);
	}
	// thinking, textEditGroup, undoStop, codeblockUri and inlineReference say nothing a
	// subtitle can use
}

// newest record first, stopping as soon as there's enough prose to work with — a long
// agent turn ends on tool calls, so the sentence explaining it sits well back in the stream
async function harvestResponses(handle: fs.promises.FileHandle, spans: Span[]): Promise<Harvest> {
	const harvest: Harvest = { prose: [], activity: [] };
	const parsed: any[][] = [];
	let budget = PARSE_BUDGET_BYTES;
	let proseChars = 0;

	for (let i = spans.length - 1; i >= 0 && budget > 0 && parsed.length < PARSE_RECORD_LIMIT; i--) {
		const span = spans[i]!;
		budget -= span.length;
		const record = await readSpan(handle, span);
		if (!Array.isArray(record?.v)) {
			continue;
		}
		parsed.unshift(record.v);
		for (const part of record.v) {
			if (part && !part.kind && typeof part.value === 'string') {
				proseChars += part.value.length;
			}
		}
		if (proseChars >= MAX_ASSISTANT_CHARS) {
			break;
		}
	}

	for (const parts of parsed) {
		for (const part of parts) {
			harvestPart(part, harvest);
		}
	}
	return harvest;
}

export interface OpeningMessages {
	messages: string[];
	truncated: boolean;
	bytesScanned: number;
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024;

async function headerText(handle: fs.promises.FileHandle, request: HeaderRequest): Promise<string | undefined> {
	const text = await readValue(handle, request.text, MAX_TEXT_BYTES);
	return typeof text === 'string' ? text : undefined;
}

// a header response takes the place of the records that would have carried it
function headerResponse(header: HeaderScan, index: number): Span[] {
	const parts = header.requests[index]?.parts;
	return parts?.length ? [{ start: 0, length: 0, parts }] : [];
}

// how many appends to walk for a given number of wanted messages. retries and terminal
// notifications are requests too, and they cluster, so the allowance is generous
const OPENING_APPEND_RATIO = 3;
const MAX_OPENING_CHARS = 500;

// what the session set out to do, which is a different question from where it is now
export async function readOpeningMessages(
	filePath: string,
	count: number,
	options: ReadOptions = {}
): Promise<OpeningMessages> {
	const wanted = count * OPENING_APPEND_RATIO;
	const candidates: string[] = [];
	let truncated = false;
	let bytesScanned = 0;

	// the header holds the oldest of the history, so it is asked first
	const header = await scanHeader(filePath);
	const headerHandle = await fs.promises.open(filePath, 'r');
	try {
		for (const request of header.requests) {
			const text = await headerText(headerHandle, request);
			if (text !== undefined) {
				candidates.push(text);
				if (candidates.filter(substantive).length >= count) {
					break;
				}
			}
		}
	} finally {
		await headerHandle.close();
	}

	if (candidates.filter(substantive).length < count) {
		const offsets = await scanOffsets(filePath, {
			maxScanBytes: options.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES,
			stopAfterRequests: wanted
		});
		truncated = offsets.truncated;
		bytesScanned = offsets.bytesScanned;

		const handle = await fs.promises.open(filePath, 'r');
		try {
			for (const span of offsets.opening) {
				const record = await readSpan(handle, span);
				const entries: any[] = Array.isArray(record?.v) ? record.v : [];
				for (const request of entries) {
					const text = request?.message?.text;
					if (typeof text === 'string') {
						candidates.push(text);
					}
				}
			}
		} finally {
			await handle.close();
		}
	}

	const messages = candidates
		.filter(substantive)
		.slice(0, count)
		.map(text => clamp(text, MAX_OPENING_CHARS));

	return { messages, truncated, bytesScanned };
}

export interface ReadOptions {
	maxScanBytes?: number;
}

export async function readLastExchange(
	filePath: string,
	options: ReadOptions = {}
): Promise<LastExchange> {
	// where a session is now is at its end, so that is what a huge one is read from
	const offsets = await scanOffsets(filePath, {
		maxScanBytes: options.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES,
		fromEnd: true
	});
	const result: LastExchange = {
		requestIndex: offsets.responseIndex,
		activity: [],
		truncated: offsets.truncated,
		bytesScanned: offsets.bytesScanned
	};

	// walked only when the appends do not hold the whole answer. a walk that stopped at
	// the ceiling never reached the newest requests, so it offers nothing
	let walked: HeaderScan | undefined;
	const header = async (): Promise<HeaderScan> => {
		if (!walked) {
			const scan = await scanHeader(filePath);
			walked = scan.complete ? scan : { ...scan, requests: [] };
		}
		return walked;
	};

	const handle = await fs.promises.open(filePath, 'r');
	try {
		// newest first, stopping at the first thing a person actually typed. there is no
		// fallback to the newest record on purpose — it reinstates the boilerplate this just
		// walked past, and no 'Last request' line at all beats one the model reads as intent
		let best: string | undefined;
		let newest = true;
		const offer = (text: unknown, systemInitiated: boolean): boolean => {
			if (typeof text !== 'string' || !text.trim()) {
				return false;
			}
			if (newest) {
				result.systemInitiated = systemInitiated;
				newest = false;
			}
			if (systemInitiated || !substantive(text)) {
				return false;
			}
			best = text;
			return true;
		};

		outer:
		for (let i = offsets.requests.length - 1; i >= 0; i--) {
			const record = await readSpan(handle, offsets.requests[i]!);
			const entries: any[] = Array.isArray(record?.v) ? record.v : [];
			for (let j = entries.length - 1; j >= 0; j--) {
				if (offer(entries[j]?.message?.text, Boolean(entries[j]?.isSystemInitiated))) {
					break outer;
				}
			}
		}

		if (best === undefined) {
			const requests = (await header()).requests;
			for (let i = requests.length - 1; i >= 0; i--) {
				const request = requests[i]!;
				const flag = await readValue(handle, request.isSystemInitiated, MAX_TEXT_BYTES);
				if (offer(await headerText(handle, request), flag === true)) {
					break;
				}
			}
		}

		if (best) {
			result.userText = clamp(best, MAX_USER_CHARS);
		}

		let latest = offsets.responses;
		let previous = offsets.previous;
		let harvest = await harvestResponses(handle, latest);
		// a turn that ends on tool calls has no prose of its own, and a terminal
		// notification gets no answer at all — the last sentence the assistant wrote is
		// still the best description of where the session is. activity stays current
		if (!harvest.prose.length) {
			const scan = await header();
			let index = offsets.responseIndex;
			let answered = scan.requests.length - 1;
			while (answered >= 0 && !scan.requests[answered]!.parts.length) {
				answered--;
			}
			if (index >= 0 && index >= answered) {
				// appends can add to a response the header already holds part of
				latest = [...headerResponse(scan, index), ...latest];
				previous = [...headerResponse(scan, index - 1), ...previous];
			} else if (answered >= 0) {
				index = answered;
				latest = headerResponse(scan, index);
				previous = headerResponse(scan, index - 1);
			}
			result.requestIndex = index;
			harvest = await harvestResponses(handle, latest);
		}
		if (!harvest.prose.length && previous.length) {
			const earlier = await harvestResponses(handle, previous);
			harvest.prose = earlier.prose;
			harvest.confirmation = harvest.confirmation ?? earlier.confirmation;
		}

		if (harvest.prose.length) {
			result.assistantText = clampTail(harvest.prose.join(' '), MAX_ASSISTANT_CHARS);
		}
		result.activity = harvest.activity.slice(-MAX_ACTIVITY_ITEMS);
		result.pendingConfirmation = harvest.confirmation;
	} finally {
		await handle.close();
	}

	return result;
}
