// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// every generation is billable, so a session that fails to produce a subtitle has to be
// retried on a schedule that ends

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const h = require('./harness');

const { SubtitleService } = require('../out/subtitles');
const { TagStore } = require('../out/model/categories');

const START = 1_800_000_000_000;
const SWEEP_MS = 20_000;

async function setup(t, reply, lines = [h.request('add a csv export'), h.response(0, 'done')]) {
	t.mock.timers.enable({ apis: ['Date'], now: START });
	const model = h.fakeModel(reply);
	h.state.models = [model];
	h.state.config = { autoSubtitle: true, subtitleIdleSeconds: 10 };
	const tags = new TagStore(h.memento());
	const service = new SubtitleService(tags, h.log);
	const target = (sessionId, lastActivityAt = START + 1000) => ({
		sessionId,
		title: sessionId,
		filePath: h.sessionFile(t, lines),
		lastActivityAt
	});
	// what the pane does: offer the list on every repaint for this long
	const sweep = async (targets, ms) => {
		const offsets = [];
		for (let elapsed = 0; elapsed < ms; elapsed += SWEEP_MS) {
			t.mock.timers.tick(SWEEP_MS);
			const before = model.requests.length;
			service.considerAuto(targets);
			await h.settled(service);
			if (model.requests.length > before) {
				offsets.push(Date.now() - START);
			}
		}
		return offsets;
	};
	return { model, tags, service, target, sweep };
}

const HOUR = 3_600_000;

test('an empty answer is retried after 1, 5 and 15 minutes, then not again', async t => {
	const { model, target, sweep } = await setup(t, '');
	const at = await sweep([target('a')], 2 * HOUR);
	assert.strictEqual(model.requests.length, 4);
	const gaps = at.slice(1).map((time, index) => time - at[index]);
	assert.deepStrictEqual(gaps, [60_000, 300_000, 900_000]);
});

test('a request that throws is retried on the same schedule', async t => {
	const { model, target, sweep } = await setup(t, () => { throw new Error('provider down'); });
	await sweep([target('a')], 2 * HOUR);
	assert.strictEqual(model.requests.length, 4);
});

test('new content in the session earns a fresh set of attempts', async t => {
	const { model, target, sweep } = await setup(t, '');
	const session = target('a');
	await sweep([session], 2 * HOUR);
	await sweep([{ ...session, lastActivityAt: Date.now() }], 2 * HOUR);
	assert.strictEqual(model.requests.length, 8);
});

test('a failing session does not hold up the ones behind it', async t => {
	let calls = 0;
	const { tags, target, sweep } = await setup(t, () => (calls++ === 0 ? '' : 'Ready for review'));
	await sweep([target('broken'), target('older')], 2 * SWEEP_MS);
	assert.strictEqual(tags.meta('older').subtitle, 'Ready for review');
});

test('nothing to read is not offered again until the session changes', async t => {
	const { model, target, sweep, service } = await setup(t, 'unused', []);
	let gathers = 0;
	const gather = service.gather.bind(service);
	service.gather = entry => { gathers++; return gather(entry); };
	await sweep([target('empty')], HOUR);
	assert.strictEqual(model.requests.length, 0);
	assert.strictEqual(gathers, 1);
});

test('asking by hand is not held back, and success clears the count', async t => {
	let reply = '';
	const { model, target, sweep, service } = await setup(t, () => reply);
	const session = target('a');
	await sweep([session], 2 * HOUR);
	reply = 'Tests failing';
	service.request(session, true, 'status');
	await h.settled(service);
	assert.strictEqual(model.requests.length, 5);
});
