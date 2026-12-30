// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// the readers of vs code's own files, against made-up fixtures in the shapes it writes.
// the formats are undocumented, so these are what says a change upstream broke something

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const s = require('./sessionFixtures');

const { readSession, listSessions } = require('../out/core/sessions');
const { scanSessionDeltas } = require('../out/core/deltaScan');
const { readLastExchange, readOpeningMessages } = require('../out/core/sessionContent');
const { scanTail } = require('../out/core/sessionLive');
const { localSessionUriString, parseLocalSessionUri } = require('../out/core/sessionUri');
const { normalisePermissionLevel } = require('../out/core/permissions');

// ── the session list ─────────────────────────────────────────────────────────

test('a patched title wins over the header, and the header over the first request', async t => {
	const header = { customTitle: 'From the header', requests: [s.turn('first thing asked')] };
	const patched = await readSession(s.write(t, [s.header(header), s.set(['customTitle'], 'Renamed')]));
	assert.deepStrictEqual([patched.title, patched.titleSource], ['Renamed', 'deltaTitle']);

	const titled = await readSession(s.write(t, [s.header(header)]));
	assert.deepStrictEqual([titled.title, titled.titleSource], ['From the header', 'headerTitle']);

	const asked = await readSession(s.write(t, [s.header({ requests: header.requests })]));
	assert.deepStrictEqual([asked.title, asked.titleSource], ['first thing asked', 'firstRequest']);
});

test('a chat opened and never used is empty, a typed draft names one', async t => {
	const unused = await readSession(s.write(t, [s.header({})]));
	assert.deepStrictEqual([unused.isEmpty, unused.titleSource], [true, 'fallback']);

	const draft = await readSession(s.write(t, [s.header({}), s.set(['inputState', 'inputText'], 'half typed')]));
	assert.deepStrictEqual([draft.title, draft.isEmpty], ['half typed', false]);
});

test('permission level, model, prompt size and request count follow the patch log', async t => {
	const file = s.write(t, [
		s.header({ inputState: s.inputState('default', 'First Model', 1000) }),
		s.append('one'),
		s.set(['inputState', 'permissionLevel'], 'autopilot'),
		s.set(['inputState', 'selectedModel'], s.model('Second Model', 2000)),
		s.set(['requests', 0, 'promptTokens'], 150),
		s.append('two')
	]);
	const info = await readSession(file);
	assert.strictEqual(info.permissionLevel, 'autopilot');
	assert.deepStrictEqual(info.model, { name: 'Second Model', maxInputTokens: 2000 });
	assert.strictEqual(info.promptTokens, 150);
	assert.strictEqual(info.requestCount, 2);
});

test('a forked session with a header over the strict parse cap keeps its title and count', async t => {
	const requests = Array.from({ length: 6 }, (_, i) => s.turn(`ask ${i}`, 'y'.repeat(120_000)));
	const info = await readSession(s.write(t, [s.header({ customTitle: 'Forked', requests })]));
	assert.deepStrictEqual([info.title, info.requestCount, info.isEmpty], ['Forked', 6, false]);
});

test('a list is newest first, without unused chats, and a missing folder is empty', async t => {
	const dir = s.directory(t);
	const older = path.join(dir, 'older.jsonl');
	const newer = path.join(dir, 'newer.jsonl');
	s.writeAt(older, [s.header({ customTitle: 'older' })]);
	s.writeAt(newer, [s.header({ customTitle: 'newer' })]);
	s.writeAt(path.join(dir, 'unused.jsonl'), [s.header({})]);
	fs.utimesSync(older, new Date(1000), new Date(1000));
	assert.deepStrictEqual((await listSessions(dir)).map(x => x.title), ['newer', 'older']);
	assert.deepStrictEqual(await listSessions(path.join(dir, 'nowhere')), []);
});

test('a title cut mid-character by the line prefix cap still reads', async t => {
	const file = s.write(t, [s.header({}), s.set(['customTitle'], 'é'.repeat(3000))]);
	const { customTitle } = await scanSessionDeltas(file);
	assert.match(customTitle, /^é+$/);
});

const filler = size => s.set(['responderUsername'], 'x'.repeat(size));

test('a rename and a picker move megabytes into the log are still seen', async t => {
	const file = s.write(t, [
		s.header({ customTitle: 'Old title', inputState: s.inputState('default', 'First Model', 1000) }),
		filler(5 * 1024 * 1024),
		s.set(['customTitle'], 'New title'),
		s.set(['inputState', 'permissionLevel'], 'autopilot'),
		s.set(['inputState', 'selectedModel'], s.model('Second Model', 2000)),
		s.set(['requests', 0, 'promptTokens'], 150)
	]);
	const info = await readSession(file);
	assert.deepStrictEqual(
		[info.title, info.permissionLevel, info.model.name, info.promptTokens],
		['New title', 'autopilot', 'Second Model', 150]);
});

test('a file that grew is read on from where it was, and a half-written record once', async t => {
	const file = s.write(t, [s.header({ customTitle: 'chat' }), s.append('one')]);
	assert.strictEqual((await readSession(file)).requestCount, 1);

	const next = s.append('two');
	fs.appendFileSync(file, next.slice(0, 40));
	assert.strictEqual((await readSession(file)).requestCount, 2);

	fs.appendFileSync(file, next.slice(40) + '\n' + s.set(['customTitle'], 'renamed') + '\n');
	const info = await readSession(file);
	assert.deepStrictEqual([info.requestCount, info.title], [2, 'renamed']);
});

test('a file rewritten longer than it was is read again from the top', async t => {
	const file = s.write(t, [s.header({ customTitle: 'before' }), s.append('one')]);
	await readSession(file);

	s.writeAt(file, [s.header({ customTitle: 'after', requests: [s.turn('one'), s.turn('two'.repeat(200))] })]);
	const info = await readSession(file);
	assert.deepStrictEqual([info.title, info.requestCount], ['after', 2]);
});

// ── what gets summarised ─────────────────────────────────────────────────────

test('the last exchange skips an acknowledgement and reads the newest response', async t => {
	const file = s.write(t, [
		s.header({}),
		s.append('add a csv export'),
		s.respond(0, [{ value: 'which columns?' }]),
		s.append('ok'),
		s.respond(1, [
			{ kind: 'toolInvocationSerialized', pastTenseMessage: { value: 'Read export.ts' } },
			{ kind: 'confirmation', title: 'Run tests?', message: { value: 'npm test' } },
			{ value: 'exporting all of them now' }
		])
	]);
	const exchange = await readLastExchange(file);
	assert.strictEqual(exchange.userText, 'add a csv export');
	assert.strictEqual(exchange.assistantText, 'exporting all of them now');
	assert.deepStrictEqual(exchange.activity, ['Read export.ts']);
	assert.strictEqual(exchange.pendingConfirmation, 'Run tests? — npm test');
});

test('opening messages come from the header and then the appends', async t => {
	const file = s.write(t, [
		s.header({ requests: [s.turn('port the parser to rust')] }),
		s.append('thanks'),
		s.append('now add tests')
	]);
	const { messages } = await readOpeningMessages(file, 3);
	assert.deepStrictEqual(messages, ['port the parser to rust', 'now add tests']);
});

// ── a session vs code has rewritten as one line ──────────────────────────────

// past 1024 log entries the file becomes a single kind:0 line holding everything, with
// inputState ahead of the requests. padding takes the line over the strict parse cap
const rewritten = (requests, extra = {}) => s.header({
	inputState: s.inputState('autopilot', 'Picked Model', 2000,
		{ inputText: 'z'.repeat(600_000) }),
	requests,
	...extra
});

const history = [
	s.turn('add a csv export', 'which columns? "all of them" \\ or some'),
	s.turn('only the visible ones', 'exporting the visible columns', {
		promptTokens: 420,
		response: [
			{ kind: 'toolInvocationSerialized', pastTenseMessage: { value: 'Read export.ts' } },
			{ value: 'exporting the visible columns' }
		]
	}),
	s.turn('ok', 'done, the tests pass')
];

test('a rewritten session keeps its permission level, model, size and title', async t => {
	const info = await readSession(s.write(t, [rewritten(history)]));
	assert.strictEqual(info.permissionLevel, 'autopilot');
	assert.deepStrictEqual(info.model, { name: 'Picked Model', maxInputTokens: 2000 });
	assert.strictEqual(info.promptTokens, 420);
	assert.strictEqual(info.requestCount, 3);
	assert.deepStrictEqual([info.title, info.titleSource], ['add a csv export', 'firstRequest']);
	assert.strictEqual(info.parseError, undefined);
});

for (const [name, header] of [['short', s.header({ requests: history })], ['oversized', rewritten(history)]]) {
	test(`the status of a rewritten session is read from its ${name} header`, async t => {
		const exchange = await readLastExchange(s.write(t, [header]));
		assert.strictEqual(exchange.userText, 'only the visible ones');
		assert.strictEqual(exchange.assistantText, 'done, the tests pass');
		assert.strictEqual(exchange.requestIndex, 2);
	});

	test(`the task of a rewritten session is read from its ${name} header`, async t => {
		const file = s.write(t, [header, s.append('now add tests')]);
		const { messages } = await readOpeningMessages(file, 3);
		assert.deepStrictEqual(messages,
			['add a csv export', 'only the visible ones', 'now add tests']);
	});
}

test('appends after a rewrite add to the history the header holds', async t => {
	// a new request with no answer yet: the last answer is still in the header
	const asked = await readLastExchange(s.write(t, [rewritten(history), s.append('now add tests')]));
	assert.deepStrictEqual([asked.userText, asked.assistantText], ['now add tests', 'done, the tests pass']);

	// more parts for a response the header holds the start of
	const growing = await readLastExchange(s.write(t, [
		rewritten(history.slice(0, 2)),
		s.respond(1, [{ kind: 'toolInvocationSerialized', pastTenseMessage: { value: 'Ran the tests' } }])
	]));
	assert.strictEqual(growing.assistantText, 'exporting the visible columns');
	assert.deepStrictEqual(growing.activity, ['Read export.ts', 'Ran the tests']);
});

// ── live state ───────────────────────────────────────────────────────────────

test('a turn is working, then waiting, then over', async t => {
	const file = s.write(t, [s.header({}), s.append('go on then')]);
	const working = await scanTail(file, 0);
	assert.strictEqual(working.open, 'working');

	fs.appendFileSync(file, s.set(['requests', 0, 'modelState'], { value: 4 }) + '\n');
	const waiting = await scanTail(file, working.offset, working.open);
	assert.strictEqual(waiting.open, 'waiting');

	fs.appendFileSync(file, s.set(['requests', 0, 'result'], {}) + '\n');
	const over = await scanTail(file, waiting.offset, waiting.open);
	assert.strictEqual(over.open, undefined);
	assert.strictEqual(over.offset, fs.statSync(file).size);
});

test('a session-approved command shows as auto-approving, a plain one does not', async t => {
	const approved = s.write(t, [s.header({}), s.respond(0, [s.terminalCall(true)])]);
	assert.strictEqual((await scanTail(approved, 0)).approving, true);

	const plain = s.write(t, [s.header({}), s.respond(0, [s.terminalCall(false)])]);
	assert.strictEqual((await scanTail(plain, 0)).approving, false);
});

test('a chat that only quotes the command id is not auto-approving', async t => {
	const quoted = `the link is (command:${s.DISABLE}?x), trusted by "enabledCommands":["${s.DISABLE}"]`;
	const file = s.write(t, [s.header({}), s.respond(0, [{ value: quoted }, s.terminalCall(false)])]);
	assert.strictEqual((await scanTail(file, 0)).approving, false);
});

test('session addresses round-trip and permission spellings are folded', () => {
	assert.strictEqual(parseLocalSessionUri(localSessionUriString('abc-123')), 'abc-123');
	assert.strictEqual(parseLocalSessionUri('vscode-chat-session://other/YWJj'), undefined);
	assert.strictEqual(normalisePermissionLevel('allowAll'), 'autoApprove');
	assert.strictEqual(normalisePermissionLevel('somethingNew'), 'somethingNew');
});

test('a turn parked before the file was rewritten ends only if the snapshot says so', async t => {
	const parked = async (...requests) => {
		const file = s.write(t, [s.header({}), s.append('x'.repeat(2000)), s.set(['requests', 0, 'modelState'], { value: 4 })]);
		const before = await scanTail(file, 0);
		assert.strictEqual(before.open, 'waiting');
		s.writeAt(file, [s.header({ requests })]);
		const after = await scanTail(file, before.offset, before.open);
		assert.strictEqual(after.offset, fs.statSync(file).size);
		return after.open;
	};

	assert.strictEqual(await parked(s.turn('go', 'done', { result: { timings: {} } })), undefined);
	assert.strictEqual(await parked(s.turn('go')), 'waiting');
	assert.strictEqual(await parked(s.turn('go', 'done', { result: {} }), s.turn('again')), 'waiting');
});

test('what was appended behind a rewritten snapshot is still read', async t => {
	const done = s.turn('go', 'done', { result: {} });
	const file = s.write(t, [s.header({}), s.append('x'.repeat(4000)), s.set(['requests', 0, 'modelState'], { value: 4 })]);
	const before = await scanTail(file, 0);
	const read = async (lines, from = before.offset, open = before.open) => {
		s.writeAt(file, lines);
		return scanTail(file, from, open);
	};

	// still open in the snapshot, finished behind it
	const ended = await read([s.header({ requests: [s.turn('go')] }), s.set(['requests', 0, 'result'], {})]);
	assert.strictEqual(ended.open, undefined);
	// finished in the snapshot, and a new request behind it
	assert.strictEqual((await read([s.header({ requests: [done] }), s.append('again')])).open, 'working');
	// an approval marker in replayed history is not a live one
	assert.strictEqual((await read([s.header({ requests: [done] }), s.respond(0, [s.terminalCall(true)])])).approving, undefined);

	// caught before the first line was whole, then whole
	fs.writeFileSync(file, s.header({ requests: [done] }).slice(0, 200));
	const half = await scanTail(file, before.offset, before.open);
	assert.deepStrictEqual([half.open, half.offset], ['waiting', 0]);
	assert.strictEqual((await read([s.header({ requests: [done] })], half.offset, half.open)).open, undefined);
});
