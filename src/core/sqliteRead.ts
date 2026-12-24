// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// just enough of the sqlite file format to read one row of vs code's ItemTable out of a
// database image: the write-ahead log laid over the pages, the table b-tree and the
// overflow chain. it works on bytes already read, so it takes no lock and cannot write
// to a database vs code has open
//
// https://www.sqlite.org/fileformat2.html

const MAGIC = 'SQLite format 3\0';
const INTERIOR_TABLE = 0x05;
const LEAF_TABLE = 0x0D;

type Pages = (number: number) => Buffer;

function fail(why: string): never {
	throw new Error(why);
}

function varint(buffer: Buffer, at: number): [value: number, next: number] {
	let value = 0;
	for (let i = 0; i < 8; i++) {
		const byte = buffer[at + i] ?? fail('record runs off its page');
		value = value * 128 + (byte & 0x7F);
		if (byte < 0x80) {
			return [value, at + i + 1];
		}
	}
	return [value * 256 + (buffer[at + 8] ?? fail('record runs off its page')), at + 9];
}

// ── the write-ahead log ──────────────────────────────────────────────────────

const WAL_HEADER = 32;
const FRAME_HEADER = 24;

function checksum(buffer: Buffer, big: boolean, seed: [number, number]): [number, number] {
	let [first, second] = seed;
	for (let at = 0; at + 8 <= buffer.length; at += 8) {
		const a = big ? buffer.readUInt32BE(at) : buffer.readUInt32LE(at);
		const b = big ? buffer.readUInt32BE(at + 4) : buffer.readUInt32LE(at + 4);
		first = (first + a + second) >>> 0;
		second = (second + b + first) >>> 0;
	}
	return [first, second];
}

// the newest committed copy of every page the log holds. frames left over from an earlier
// cycle of the log fail the salt or the checksum, and end it
function committedFrames(wal: Buffer, pageSize: number): Map<number, Buffer> {
	const committed = new Map<number, Buffer>();
	if (wal.length < WAL_HEADER || (wal.readUInt32BE(0) & ~1) !== 0x377F0682 || wal.readUInt32BE(8) !== pageSize) {
		return committed;
	}
	const big = (wal.readUInt32BE(0) & 1) === 1;
	let sum = checksum(wal.subarray(0, 24), big, [0, 0]);
	if (sum[0] !== wal.readUInt32BE(24) || sum[1] !== wal.readUInt32BE(28)) {
		return committed;
	}

	const pending = new Map<number, Buffer>();
	for (let at = WAL_HEADER; at + FRAME_HEADER + pageSize <= wal.length; at += FRAME_HEADER + pageSize) {
		const frame = wal.subarray(at, at + FRAME_HEADER);
		const page = wal.subarray(at + FRAME_HEADER, at + FRAME_HEADER + pageSize);
		sum = checksum(page, big, checksum(frame.subarray(0, 8), big, sum));
		if (frame.readUInt32BE(8) !== wal.readUInt32BE(16) || frame.readUInt32BE(12) !== wal.readUInt32BE(20)
			|| sum[0] !== frame.readUInt32BE(16) || sum[1] !== frame.readUInt32BE(20)) {
			break;
		}
		pending.set(frame.readUInt32BE(0), page);
		// a frame naming the database size ends a transaction
		if (frame.readUInt32BE(4) !== 0) {
			for (const [number, data] of pending) {
				committed.set(number, data);
			}
			pending.clear();
		}
	}
	return committed;
}

// ── the b-tree ───────────────────────────────────────────────────────────────

// the payload of one leaf cell: what sits on the page, and where the rest went
interface Cell {
	length: number;
	local: Buffer;
	overflow: number;
}

function* cells(pages: Pages, root: number, usable: number): Generator<Cell> {
	const queue = [root];
	const seen = new Set<number>();
	while (queue.length) {
		const number = queue.pop()!;
		if (seen.has(number)) {
			fail('b-tree loops');
		}
		seen.add(number);

		const page = pages(number);
		const start = number === 1 ? 100 : 0;
		const type = page[start];
		if (type !== INTERIOR_TABLE && type !== LEAF_TABLE) {
			fail(`page ${number} is not part of a table`);
		}
		const count = page.readUInt16BE(start + 3);
		const pointers = start + (type === INTERIOR_TABLE ? 12 : 8);
		if (type === INTERIOR_TABLE) {
			queue.push(page.readUInt32BE(start + 8));
		}

		for (let i = 0; i < count; i++) {
			const at = page.readUInt16BE(pointers + i * 2);
			if (type === INTERIOR_TABLE) {
				queue.push(page.readUInt32BE(at));
				continue;
			}
			const [length, afterLength] = varint(page, at);
			const [, body] = varint(page, afterLength);
			let kept = length;
			if (length > usable - 35) {
				const least = Math.floor((usable - 12) * 32 / 255) - 23;
				const spread = least + (length - least) % (usable - 4);
				kept = spread <= usable - 35 ? spread : least;
			}
			yield {
				length,
				local: page.subarray(body, body + kept),
				overflow: kept < length ? page.readUInt32BE(body + kept) : 0
			};
		}
	}
}

function payload(pages: Pages, cell: Cell, usable: number): Buffer {
	const pieces = [cell.local];
	let held = cell.local.length;
	let next = cell.overflow;
	const seen = new Set<number>();
	while (held < cell.length) {
		if (!next || seen.has(next)) {
			fail('overflow chain is broken');
		}
		seen.add(next);
		const page = pages(next);
		const piece = page.subarray(4, 4 + Math.min(usable - 4, cell.length - held));
		pieces.push(piece);
		held += piece.length;
		next = page.readUInt32BE(0);
	}
	return Buffer.concat(pieces);
}

// ── records ──────────────────────────────────────────────────────────────────

const INTEGER_BYTES = [0, 1, 2, 3, 4, 6, 8, 8];

function widthOf(type: number): number {
	return type >= 12 ? Math.floor((type - 12) / 2) : INTEGER_BYTES[type] ?? 0;
}

// the columns of a record, as far as the bytes given reach. a cut last column is left off
function columns(record: Buffer): { type: number; data: Buffer }[] {
	const [headerLength, first] = varint(record, 0);
	const found: { type: number; data: Buffer }[] = [];
	let at = first;
	let body = headerLength;
	while (at < headerLength) {
		const [type, next] = varint(record, at);
		const width = widthOf(type);
		if (body + width > record.length) {
			break;
		}
		found.push({ type, data: record.subarray(body, body + width) });
		body += width;
		at = next;
	}
	return found;
}

function integerOf(column: { type: number; data: Buffer }): number {
	if (column.type === 8 || column.type === 9) {
		return column.type - 8;
	}
	return column.data.length ? column.data.readIntBE(0, Math.min(column.data.length, 6)) : 0;
}

// ── the one question ─────────────────────────────────────────────────────────

// the value stored under key, or undefined when there is no such row. throws with the
// reason when the image cannot be read, which is a different answer from "nothing there"
export function readItem(db: Buffer, key: string, wal?: Buffer): Buffer | undefined {
	if (db.length < 100 || db.toString('latin1', 0, 16) !== MAGIC) {
		fail('not an sqlite database');
	}
	const pageSize = db.readUInt16BE(16) === 1 ? 65536 : db.readUInt16BE(16);
	const usable = pageSize - db[20]!;
	const log = wal ? committedFrames(wal, pageSize) : new Map<number, Buffer>();
	const pages: Pages = number => {
		const logged = log.get(number);
		if (logged) {
			return logged;
		}
		const at = (number - 1) * pageSize;
		return number > 0 && at + pageSize <= db.length
			? db.subarray(at, at + pageSize)
			: fail(`page ${number} is past the end of the file`);
	};
	if (pages(1).readUInt32BE(56) > 1) {
		fail('database text is not utf-8');
	}

	let root: number | undefined;
	for (const cell of cells(pages, 1, usable)) {
		const [type, name, , rootPage] = columns(payload(pages, cell, usable));
		if (type?.data.toString() === 'table' && name?.data.toString() === 'ItemTable' && rootPage) {
			root = integerOf(rootPage);
			break;
		}
	}
	if (root === undefined) {
		fail('no ItemTable in the database');
	}

	// the key is the first column and sits on the leaf page itself, so only the row
	// wanted has its overflow followed
	for (const cell of cells(pages, root, usable)) {
		if (columns(cell.local)[0]?.data.toString() === key) {
			return columns(payload(pages, cell, usable))[1]?.data;
		}
	}
	return undefined;
}
