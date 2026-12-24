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
