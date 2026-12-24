// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// vs code's archive, read out of databases that sqlite itself wrote

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const s = require('./sessionFixtures');

const { readArchivedSessionIds } = require('../out/core/archiveSeed');
const { localSessionUriString } = require('../out/core/sessionUri');

const KEY = 'agentSessions.state.cache';

// vs code's own table, from its storage service
function database(t, { pageSize = 4096, wal = false } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tags-archive-'));
	const file = path.join(dir, 'state.vscdb');
	const db = new DatabaseSync(file);
	// one hook, because windows will not remove a database that is still open
	t.after(() => {
		if (db.isOpen) {
			db.close();
		}
		fs.rmSync(dir, { recursive: true, force: true });
	});
	db.exec(`PRAGMA page_size = ${pageSize}`);
	if (wal) {
		db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
	}
	db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
	const insert = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
	const put = (key, value) => insert.run(key, Buffer.from(value, 'utf8'));
	return { file, db, put };
}

const entries = (count, archived) => JSON.stringify(Array.from({ length: count }, (_, i) =>
	({ resource: localSessionUriString(`chat-${i}`), archived: archived(i), read: i })));

const ids = (count, step) => Array.from({ length: count }, (_, i) => `chat-${i}`).filter((_, i) => i % step === 0);

test('a list bigger than a page is followed down its overflow chain', async t => {
	const { file, db, put } = database(t);
	const list = entries(400, i => i % 3 === 0);
	assert.ok(list.length > 8 * 4096);
	put(KEY, list);
	db.close();
	assert.deepStrictEqual(await readArchivedSessionIds(file), ids(400, 3));
});

for (const pageSize of [512, 4096, 65536]) {
	test(`the row is found in a table many pages deep, ${pageSize}-byte pages`, async t => {
		const { file, db, put } = database(t, { pageSize });
		db.exec('BEGIN');
		for (let i = 0; i < 600; i++) {
			put(`workbench.thing.${i}`, 'x'.repeat(300));
		}
		db.exec('COMMIT');
		put(KEY, entries(20, () => true));
		db.close();
		assert.deepStrictEqual(await readArchivedSessionIds(file), ids(20, 1));
	});
}

test('a chat unarchived since is not brought back by the copy left in a freed page', async t => {
	const { file, db, put } = database(t);
	db.exec('PRAGMA secure_delete = OFF');
	put(KEY, entries(300, () => true));
	put(KEY, entries(2, () => false));
	db.close();
	assert.ok(fs.readFileSync(file).includes('"archived":true'), 'the old copy should still be in the file');
	assert.deepStrictEqual(await readArchivedSessionIds(file), []);
});

test('an update still in the write-ahead log is read', async t => {
	const { file, db, put } = database(t, { wal: true });
	put(KEY, entries(300, () => false));
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	put(KEY, entries(300, i => i % 2 === 0));
	assert.ok(fs.statSync(`${file}-wal`).size > 0);
	assert.deepStrictEqual(await readArchivedSessionIds(file), ids(300, 2));
});

test('an uncommitted tail of the log is ignored', async t => {
	const { file, db, put } = database(t, { wal: true });
	put(KEY, entries(4, () => true));
	const committed = fs.statSync(`${file}-wal`).size;
	put(KEY, entries(300, () => false));
	// cut the second transaction short of the frame that commits it
	fs.copyFileSync(file, `${file}.copy`);
	fs.writeFileSync(`${file}.copy-wal`, fs.readFileSync(`${file}-wal`).subarray(0, committed + 4200));
	assert.deepStrictEqual(await readArchivedSessionIds(`${file}.copy`), ids(4, 1));
});

test('no list is empty, and a database that cannot be read says why', async t => {
	const { file, db, put } = database(t);
	put('other', 'value');
	db.close();
	assert.deepStrictEqual(await readArchivedSessionIds(file), []);

	const broken = path.join(s.directory(t), 'state.vscdb');
	fs.writeFileSync(broken, 'not a database at all'.repeat(10));
	await assert.rejects(readArchivedSessionIds(broken), /not an sqlite database/);
	await assert.rejects(readArchivedSessionIds(`${broken}.missing`), /ENOENT/);

	const cut = path.join(s.directory(t), 'state.vscdb');
	fs.writeFileSync(cut, fs.readFileSync(file).subarray(0, 4096));
	await assert.rejects(readArchivedSessionIds(cut), /past the end/);
});

test('a write part way through is reported rather than half read', async t => {
	const { file, db, put } = database(t);
	put(KEY, entries(3, () => true));
	db.close();
	fs.writeFileSync(`${file}-journal`, Buffer.from([0xD9, 0xD5, 0x05, 0xF9, 0x20, 0xA1, 0x63, 0xD7, 0, 0]));
	await assert.rejects(readArchivedSessionIds(file), /being written/);
});
