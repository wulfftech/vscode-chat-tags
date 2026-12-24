// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// which model is asked, what is read for it and what is written back

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const h = require('./harness');

const { SubtitleService } = require('../out/subtitles');
const { TagStore } = require('../out/model/categories');
const { readLastExchange } = require('../out/core/sessionContent');

function setup(t, models, lines = [h.request('add a csv export'), h.response(0, 'done')]) {
	h.state.models = models;
	h.state.config = {};
	const tags = new TagStore(h.memento());
	const service = new SubtitleService(tags, h.log);
	const filePath = h.sessionFile(t, lines);
	const target = { sessionId: 's', title: 's', filePath, lastActivityAt: fs.statSync(filePath).mtimeMs };
	const generate = async explicit => {
		service.request(target, explicit, 'status');
		await h.settled(service);
	};
	return { tags, service, target, generate };
}

test('automatic model choice does not read gemini as mini', async t => {
	const pro = h.fakeModel('wrong one', { id: 'gemini-2.5-pro' });
	const flash = h.fakeModel('right one', { id: 'google/gemini-2.5-flash' });
	const { generate } = setup(t, [pro, flash]);
	await generate(true);
	assert.deepStrictEqual([pro.requests.length, flash.requests.length], [0, 1]);
});

for (const id of ['gpt-5-mini', 'claude-haiku-4.5', 'gemini-flash-lite', 'mistral-small-latest', 'gpt-4.1-nano']) {
	test(`automatic model choice still takes ${id}`, async t => {
		const big = h.fakeModel('no', { id: 'minimax-m2' });
		const cheap = h.fakeModel('yes', { id });
		const { generate } = setup(t, [big, cheap]);
		await generate(true);
		assert.strictEqual(cheap.requests.length, 1);
	});
}

test('a subtitle typed while the model was answering is kept', async t => {
	let tags;
	const model = h.fakeModel(async () => {
		await tags.setSubtitle('s', 'mine', 'manual');
		return 'the model says';
	});
	const run = setup(t, [model]);
	tags = run.tags;
	await run.generate(false);
	assert.strictEqual(tags.meta('s').subtitle, 'mine');
	assert.strictEqual(tags.meta('s').subtitleSource, 'manual');
});

test('a queued automatic run does not bill for a session since typed over', async t => {
	const model = h.fakeModel('the model says');
	const { tags, generate } = setup(t, [model]);
	await tags.setSubtitle('s', 'mine', 'manual');
	await generate(false);
	assert.strictEqual(model.requests.length, 0);
});

test('asking for a new one by hand still replaces your own', async t => {
	const { tags, generate } = setup(t, [h.fakeModel('the model says')]);
	await tags.setSubtitle('s', 'mine', 'manual');
	await generate(true);
	assert.strictEqual(tags.meta('s').subtitle, 'the model says');
});

test('a subtitle is stamped with the age of what was read, not of the answer', async t => {
	let filePath;
	const model = h.fakeModel(() => {
		// the chat carries on while the model is thinking
		fs.appendFileSync(filePath, h.request('now add import too') + '\n');
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(filePath, later, later);
		return 'export done';
	});
	const { tags, target, generate } = setup(t, [model]);
	filePath = target.filePath;
	await generate(false);
	assert.strictEqual(tags.meta('s').subtitleUpdatedAt, target.lastActivityAt);
	assert.ok(tags.meta('s').subtitleUpdatedAt < fs.statSync(filePath).mtimeMs);
});

test('a session over the read cap is described from its end', async t => {
	const lines = [h.request('the first thing'), h.response(0, 'first reply')];
	for (let i = 1; i < 40; i++) {
		lines.push(h.request(`step ${i} of the work`), h.response(i, `reply ${i} ${'x'.repeat(2000)}`));
	}
	lines.push(h.request('the latest thing'), h.response(40, 'latest reply'));
	const file = h.sessionFile(t, lines);
	const exchange = await readLastExchange(file, { maxScanBytes: 16 * 1024 });
	assert.strictEqual(exchange.userText, 'the latest thing');
	assert.strictEqual(exchange.assistantText, 'latest reply');
	assert.strictEqual(exchange.truncated, true);
	assert.ok(exchange.bytesScanned <= 16 * 1024 + 1, String(exchange.bytesScanned));
});

test('the tail read keeps a whole first record and a last one with no newline', async t => {
	const tail = [h.request('the latest thing'), h.response(1, 'latest reply')].join('\n');
	const file = h.sessionFile(t, [h.request('old'), h.response(0, 'old reply')]);
	fs.appendFileSync(file, tail);
	const exchange = await readLastExchange(file, { maxScanBytes: Buffer.byteLength(tail) });
	assert.strictEqual(exchange.userText, 'the latest thing');
	assert.strictEqual(exchange.assistantText, 'latest reply');
});

test('a runaway answer is cancelled, not just ignored', async t => {
	const model = h.fakeModel('word '.repeat(200));
	const { generate } = setup(t, [model]);
	await generate(true);
	assert.strictEqual(model.requests[0].token.isCancellationRequested, true);
});
