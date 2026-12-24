// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 WulffTech

// session files in the shapes vs code writes them. key order matters to the readers, so
// the header follows the workbench's own schema order

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const model = (name, maxInputTokens) =>
	({ identifier: `test/${name}`, metadata: { name, maxInputTokens } });

const inputState = (permissionLevel, name, maxInputTokens, extra = {}) => ({
	attachments: [],
	selectedModel: model(name, maxInputTokens),
	inputText: '',
	...extra,
	permissionLevel
});

// one request as the header holds it, its response inline
const turn = (text, reply = 'done', extra = {}) => ({
	requestId: 'r',
	timestamp: 1,
	message: { text, parts: [] },
	response: [{ value: reply }],
	...extra
});

const header = ({ customTitle, inputState: state, sessionId = 'fixture', requests = [] }) =>
	JSON.stringify({
		kind: 0,
		v: {
			version: 3,
			creationDate: 1788057423144,
			customTitle,
			initialLocation: 'panel',
			inputState: state,
			responderUsername: '',
			sessionId,
			requests,
			hasPendingEdits: false
		}
	});

const set = (k, v) => JSON.stringify({ kind: 1, k, v });
const push = (k, v, i) => JSON.stringify({ kind: 2, k, v, i });
const append = text => push(['requests'], [{ requestId: 'r', message: { text } }]);
const respond = (index, parts) => push(['requests', index, 'response'], parts);

const DISABLE = 'workbench.action.terminal.chat.disableSessionAutoApproval';

// the invocation a terminal command leaves behind
const terminalCall = approved => ({
	kind: 'toolInvocationSerialized',
	toolSpecificData: approved
		? {
			autoApproveInfo: {
				value: `Auto approved for this session ([Disable](command:${DISABLE}?%5B%5D))`,
				isTrusted: { enabledCommands: [DISABLE] }
			}
		}
		: {},
	toolId: 'run_in_terminal'
});

function directory(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-tags-fixture-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeAt(file, lines) {
	fs.writeFileSync(file, lines.join('\n') + '\n');
	return file;
}

const write = (t, lines) => writeAt(path.join(directory(t), 'session.jsonl'), lines);

module.exports = {
	DISABLE,
	model,
	inputState,
	turn,
	header,
	set,
	push,
	append,
	respond,
	terminalCall,
	directory,
	writeAt,
	write
};
