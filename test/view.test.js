// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// the pane's host side, with vscode stood in for

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');
const h = require('./harness');
const s = require('./sessionFixtures');

const { SessionsViewProvider } = require('../out/webview/sessionsView');
const { TagStore } = require('../out/model/categories');

function pane(t, directories = []) {
	const lines = [];
	const tags = new TagStore(h.memento());
	const subtitles = { onDidChange() { }, inFlight: [], considerAuto() { }, request() { } };
	const provider = new SessionsViewProvider({}, directories, tags, subtitles, { appendLine: line => lines.push(line) });
	t.after(() => {
		clearTimeout(provider.refreshTimer);
		provider.dispose();
	});
	return { provider, tags, lines, subtitles };
}

test('a change that lands during the second pass still gets a pass', async t => {
	const { provider } = pane(t);
	let passes = 0;
	provider.scan = async () => {
		passes++;
		if (passes < 3) {
			await provider.refresh();
		}
	};
	await provider.refresh();
	await delay(600);
	assert.strictEqual(passes, 3);
});

test('a file that cannot be read is logged once, and again when it changes size', async t => {
	const dir = s.directory(t);
	const bad = path.join(dir, 'bad.jsonl');
	fs.writeFileSync(bad, '{"kind":0,"v":{not json\n');
	const { provider, lines } = pane(t, [dir]);
	const logged = () => lines.filter(line => line.startsWith('[session]')).length;

	await provider.refresh();
	await provider.refresh();
	assert.strictEqual(logged(), 1);

	fs.appendFileSync(bad, s.append('more') + '\n');
	await provider.refresh();
	assert.strictEqual(logged(), 2);
});

const LONG = 'port the whole parser to rust and keep every error message word for word, please';
const asked = () => [s.header({ sessionId: 'long', requests: [s.turn(`${LONG} and more\nsecond line`)] })];

async function renaming(t, offeredAs) {
	const dir = s.directory(t);
	const file = path.join(dir, 'long.jsonl');
	s.writeAt(file, asked());
	const { provider, tags } = pane(t, [dir]);
	const sent = [];
	h.state.execute = async (command, argument) => { sent.push(argument); };
	t.after(() => { h.state.execute = async () => undefined; });
	await provider.refresh();
	await tags.setTitle('long', offeredAs, 'manual');
	await provider.handle({ type: 'renameInVsCode', sessionId: 'long' });
	const landed = async title => {
		fs.appendFileSync(file, s.set(['customTitle'], title) + '\n');
		await provider.refresh();
	};
	return { tags, sent, landed };
}

test('the rename box opens with the whole title, not the one cut for the row', async t => {
	const { sent } = await renaming(t, undefined);
	assert.strictEqual(sent[0].label, `${LONG} and more`);
});

test('our title is dropped only once the one offered reaches the file', async t => {
	const { tags, landed } = await renaming(t, 'Rust port');
	// the box was cancelled and vs code named the chat by itself
	await landed('Parser migration');
	assert.strictEqual(tags.meta('long').title, 'Rust port');
	await landed('Rust port');
	assert.strictEqual(tags.meta('long').title, undefined);
});

test('a palette command asks before replacing text you wrote', async t => {
	const dir = s.directory(t);
	s.writeAt(path.join(dir, 'long.jsonl'), asked());
	const { provider, tags, subtitles } = pane(t, [dir]);
	const requested = [];
	subtitles.request = (target, explicit, mode) => requested.push(mode);
	const asked_ = [];
	let answer;
	h.stub.window.showQuickPick = async items => items[0];
	h.stub.window.showWarningMessage = async message => { asked_.push(message); return answer; };
	t.after(() => { h.stub.window.showWarningMessage = async () => undefined; });
	await provider.refresh();

	// nothing of yours to lose, so no question
	await provider.generateViaPicker('status');
	assert.deepStrictEqual([asked_.length, requested], [0, ['status']]);

	await tags.setSubtitle('long', 'mine', 'manual');
	await tags.setTitle('long', 'my title', 'manual');
	await provider.generateViaPicker('task');
	await provider.generateViaPicker('title');
	assert.deepStrictEqual(asked_, ['Replace your own subtitle?', 'Replace your own title?']);
	assert.deepStrictEqual(requested, ['status']);

	answer = 'Replace';
	await provider.generateViaPicker('title');
	assert.deepStrictEqual(requested, ['status', 'title']);
});

test('a setting is written back to the workspace when the workspace holds it', async t => {
	const written = [];
	const original = h.stub.workspace.getConfiguration;
	h.stub.workspace.getConfiguration = () => ({
		inspect: key => key === 'sortBy' ? { workspaceValue: 'created' } : {},
		update: async (key, value, target) => written.push([key, target])
	});
	t.after(() => { h.stub.workspace.getConfiguration = original; });

	const { writeSetting } = require('../out/layout');
	await writeSetting('sortBy', 'activity');
	await writeSetting('groupBy', 'category');
	assert.deepStrictEqual(written, [['sortBy', 2], ['groupBy', 1]]);
});

test('settings that start billable calls cannot come from a workspace', () => {
	const { properties } = require('../package.json').contributes.configuration;
	for (const key of ['chatTags.autoSubtitle', 'chatTags.subtitleModel']) {
		assert.strictEqual(properties[key].scope, 'application', key);
	}
});

test('needs input outlasts a turn that has only gone quiet', async t => {
	const dir = s.directory(t);
	const working = [s.header({ sessionId: 'working' }), s.append('go on then')];
	const waiting = [s.header({ sessionId: 'waiting' }), s.append('go on then'),
		s.set(['requests', 0, 'modelState'], { value: 4 })];
	const age = (name, lines, minutes) => {
		const file = s.writeAt(path.join(dir, `${name}.jsonl`), lines);
		const then = new Date(Date.now() - minutes * 60_000);
		fs.utimesSync(file, then, then);
	};
	const { provider } = pane(t, [dir]);
	let rows;
	provider.view = { webview: { postMessage: async message => { rows = message.sessions; } } };
	const turns = async minutes => {
		age('working', working, minutes);
		age('waiting', waiting, minutes);
		await provider.refresh();
		return ['working', 'waiting'].map(id => rows.find(row => row.sessionId === id).turn);
	};

	assert.deepStrictEqual(await turns(9), ['working', 'waiting']);
	assert.deepStrictEqual(await turns(11), [undefined, 'waiting']);
	assert.deepStrictEqual(await turns(11 * 60), [undefined, 'waiting']);
	assert.deepStrictEqual(await turns(13 * 60), [undefined, undefined]);

	// a recentMinutes set longer than the twelve hours still wins
	h.state.config.recentMinutes = 1440;
	t.after(() => { delete h.state.config.recentMinutes; });
	assert.deepStrictEqual(await turns(13 * 60), ['working', 'waiting']);
});
