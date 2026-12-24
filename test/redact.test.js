// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// what must not reach a model provider. every secret here is made up, and the ones shaped
// like a real vendor's are assembled from pieces so a secret scanner does not stop on them

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const h = require('./harness');

const { redact, buildStatusPrompt, buildTaskPrompt, buildTitlePrompt } = require('../out/core/subtitleText');
const { readLastExchange, readOpeningMessages } = require('../out/core/sessionContent');

const SECRET = 'Zq9vTr4mWx7pLk2s';
const BEGIN = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';
const END = '-----END ' + 'OPENSSH PRIVATE KEY-----';
const BODY = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB';
const GHP = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

const MASKED = {
	'bare TOKEN=': `TOKEN=${SECRET}`,
	'bare SECRET=': `SECRET=${SECRET}`,
	'bare SESSION=': `export SESSION=${SECRET}`,
	'bare PASSWORD=': `PASSWORD=${SECRET}`,
	'bare KEY=': `KEY=${SECRET}`,
	'bare CREDENTIAL=': `CREDENTIAL=${SECRET}`,
	'prefixed name': `$env:BWSESSION='${SECRET}'`,
	'plural name': `AWS_CREDENTIALS=${SECRET}`,
	'quoted value with spaces': `PASSWORD="correct ${SECRET} staple"`,
	'name: value': `api_key: ${SECRET}`,
	'header form': `x-api-key: ${SECRET}`,
	'yaml': `  client_secret: '${SECRET}'`,
	'JSON': `{"api_key": "${SECRET}", "name": "x"}`,
	'JSON, no spaces': `{"token":"${SECRET}"}`,
	'JSON password with spaces': `{"password": "two words ${SECRET}"}`,
	'JSON inside a string': `"body": "{\\"apiKey\\": \\"${SECRET}\\"}"`,
	'bearer after a token name': `AUTH_TOKEN: Bearer ${SECRET}${SECRET}`,
	'spoken': `the password is ${SECRET}`,
	'markdown bold label': `**Password:** ${SECRET}`,
	'markdown bold name': `**api_key**: \`${SECRET}\``,
	'closing quote cut off': `PASSWORD="two words ${SECRET}…`,
	'private key block': `${BEGIN}\n${BODY}\n${SECRET}\n${END}`,
	'private key on one line': `here ${BEGIN} ${BODY} ${SECRET} ${END} there`,
	'private key, end lost': `${BEGIN} ${BODY} … ${SECRET}`,
	'private key, start lost': `… ${BODY} ${SECRET} ${END}`,
	'password in a database URL': `postgres://app:${SECRET}@db.internal:5432/app`,
	'password with no user': `redis://:${SECRET}@10.0.0.5:6379`,
	'password holding an @': `https://user:p@${SECRET}@example.com/path`,
	'basic auth header': `Authorization: Basic ${Buffer.from(`me:${SECRET}`).toString('base64')}`,
	'basic auth in JSON': `{"Proxy-Authorization": "Basic ${Buffer.from(`me:${SECRET}`).toString('base64')}"}`,
	'basic auth on its own': `send basic ${Buffer.from(`me:${SECRET}`).toString('base64')}`,
	'PGP block': `-----BEGIN ${'PGP PRIVATE KEY BLOCK'}-----\n${SECRET}\n-----END ${'PGP PRIVATE KEY BLOCK'}-----`
};

for (const [label, input] of Object.entries(MASKED)) {
	test(`masked: ${label}`, () => {
		const out = redact(input);
		assert.ok(out.includes('[redacted]'), out);
		const encoded = Buffer.from(`me:${SECRET}`).toString('base64');
		for (const fragment of [SECRET, BODY, GHP.slice(4), encoded]) {
			assert.ok(!out.includes(fragment), out);
		}
	});
}

const KEPT = [
	'STONKSCOLLECTORDIR=/srv/stonks/collectors',
	'Running ssh pg-stonks "cd /srv/stonks && .venv/bin/python -m datasets"',
	'The Vaultwarden unlock is active in PowerShell',
	'Read lines 1 to 160',
	'TOKENIZER=fast',
	'if (token === undefined) { return; }',
	'use Token::Ident here',
	'Session title: Add a CSV export',
	'Examples: Waiting for API key / Tests failing on CI',
	'the text around a key block stays: see above',
	'ssh://git@git.example.com:2222/owner/repo.git',
	'see https://example.com:443/path?to=a@b.example and http://localhost:8080/a@b',
	'a Basic understanding of the parser, basic formatting only'
];

for (const input of KEPT) {
	test(`kept: ${input}`, () => {
		assert.strictEqual(redact(input), input);
	});
}

test('text after a complete key block survives', () => {
	assert.strictEqual(redact(`a ${BEGIN} ${BODY} ${END} b`), 'a [redacted] b');
});

// the reader redacts whole messages before cutting them, and a pasted log can be large
test('a large paste is redacted quickly', () => {
	const size = 200_000;
	const started = Date.now();
	for (const input of ['A'.repeat(size), 'word '.repeat(size / 5), 'a-'.repeat(size / 2), '-'.repeat(size)]) {
		redact(input);
	}
	assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

test('the prompts themselves are not masked', () => {
	const prompts = [
		buildStatusPrompt('A title', { activity: ['Read a file'], userText: 'add an export' }),
		buildTaskPrompt('A title', ['add an export']),
		buildTitlePrompt('A title', ['add an export'])
	];
	for (const prompt of prompts) {
		assert.ok(!prompt.includes('[redacted]'), prompt);
	}
});

// the reader collapses, cuts and un-markdowns text on its way to the prompt. each of those
// can take a secret out of the shape that gets it masked
const filler = 'word '.repeat(300);

test('a long request cannot lose the name and keep the value', async t => {
	// the middle of an over-long message is dropped, so put the name in it and the value after
	const text = `${'a'.repeat(400)} PASSWORD="${'x '.repeat(200)}${SECRET} ${'y '.repeat(20)}"`;
	const file = h.sessionFile(t, [h.request(text), h.response(0, 'ok')]);
	const prompt = buildStatusPrompt('t', await readLastExchange(file));
	assert.ok(!prompt.includes(SECRET), prompt);
});

test('a key block in an opening message is masked before it is cut', async t => {
	const text = `deploy with this ${BEGIN}\n${`${BODY}\n`.repeat(20)}${SECRET}\n${END}`;
	const file = h.sessionFile(t, [h.request(text)]);
	const opening = await readOpeningMessages(file, 5);
	const prompt = buildTaskPrompt('t', opening.messages);
	assert.ok(!prompt.includes(SECRET) && !prompt.includes(BODY), prompt);
	assert.ok(prompt.includes('deploy with this [redacted]'), prompt);
});

test('markdown stripping in the reply does not unmask a token', async t => {
	const file = h.sessionFile(t, [
		h.request('what is the token'),
		h.response(0, `It is \`${GHP}\` and ANTHROPIC_API_KEY=${SECRET}`)
	]);
	const exchange = await readLastExchange(file);
	const prompt = buildStatusPrompt('t', exchange);
	assert.ok(!prompt.includes(GHP.slice(4)) && !prompt.includes(SECRET), prompt);
});

test('cutting the reply to its tail does not orphan a secret', async t => {
	const file = h.sessionFile(t, [
		h.request('show the config'),
		h.response(0, `${filler} password: "${'x '.repeat(500)}${SECRET}"`)
	]);
	const prompt = buildStatusPrompt('t', await readLastExchange(file));
	assert.ok(!prompt.includes(SECRET), prompt);
});
