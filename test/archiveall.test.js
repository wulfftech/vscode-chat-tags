// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// archive all: what it asks, what it moves, and where it is offered

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const h = require('./harness');
const s = require('./sessionFixtures');
const { load } = require('./dom');

const { SessionsViewProvider } = require('../out/webview/sessionsView');
const { TagStore } = require('../out/model/categories');
const manifest = require('../package.json');

async function pane(t, chats, answer) {
	const dir = s.directory(t);
	for (const id of chats) {
		s.writeAt(path.join(dir, `${id}.jsonl`), [s.header({ sessionId: id, requests: [s.turn('hello')] })]);
	}
	const tags = new TagStore(h.memento());
	const subtitles = { onDidChange() { }, inFlight: [], considerAuto() { }, request() { } };
	const provider = new SessionsViewProvider({}, [dir], tags, subtitles, { appendLine() { } });
	const asked = [];
	const warn = h.stub.window.showWarningMessage;
	h.stub.window.showWarningMessage = async (message, options, button) => {
		asked.push({ message, modal: options.modal, button });
		return answer;
	};
	t.after(() => {
		h.stub.window.showWarningMessage = warn;
		clearTimeout(provider.refreshTimer);
		provider.dispose();
	});
	const archived = () => chats.filter(id => tags.meta(id).archivedAt);
	return { provider, tags, asked, archived };
}

test('every chat not already archived is moved, after one question', async t => {
	const { provider, tags, asked, archived } = await pane(t, ['a', 'b', 'c'], 'Archive All');
	await tags.setArchived('a', true);
	const before = tags.meta('a').archivedAt;
	await provider.handle({ type: 'archiveAll' });
	assert.deepStrictEqual(asked, [{ message: 'Archive 2 chats? Nothing is deleted.', modal: true, button: 'Archive All' }]);
	assert.deepStrictEqual(archived(), ['a', 'b', 'c']);
	assert.strictEqual(tags.meta('a').archivedAt, before);
});

test('saying no moves nothing', async t => {
	const { provider, archived } = await pane(t, ['a', 'b'], undefined);
	await provider.archiveAll();
	assert.deepStrictEqual(archived(), []);
});

test('with nothing left to archive it does not ask', async t => {
	const { provider, tags, asked } = await pane(t, ['a'], 'Archive All');
	await tags.setArchived('a', true);
	await provider.archiveAll();
	assert.deepStrictEqual(asked, []);
});

test('the sort menu offers it only while there is something to archive', () => {
	const page = load();
	const menu = sessions => {
		page.click(page.body);
		page.post({ type: 'render', sessions, categories: [], settings: {} });
		page.click(page.find('.toolbar').children.find(node => node.title === 'Sort, group and archived'));
		return page.findText('.popover button', 'Archive all…');
	};
	const chat = archived => ({ sessionId: 'a', title: 't', requestCount: 1, lastActivityAt: 1, activity: 'idle', archived });
	assert.ok(!menu([chat(true)]));
	const entry = menu([chat(false)]);
	assert.ok(entry);
	page.sent.length = 0;
	page.click(entry);
	assert.deepStrictEqual(page.sent, [{ type: 'archiveAll' }]);
	assert.ok(manifest.contributes.commands.some(command => command.command === 'chatTags.archiveAll'));
});
