<img src="media/logo.png" alt="" width="120" align="left">

# Chat Tags

Colour-code, categorise and annotate VS Code chat sessions.

<br clear="left">

Thirty chats down that sidebar. Every single one grey. Every single one named after whatever half-arsed shit you typed at eleven at night before you knew what the job actually was.

One of them is holding the thing you care about. The rest are dead. They look identical.

Chat Tags gives them colours, categories, a second line of text, and somewhere to bury the corpses.

![Chat Tags in light and dark, with the sort menu, settings, categories and row actions open](media/screenshot.png)

## Why this is a separate view instead of just fixing the real one

Because you can't fix the real one. The surface isn't fucking there, hacks and proposed APIs included.

Checked against the shipped workbench:

| Thing | State |
|---|---|
| `vscode.chat` stable API | One function: `createChatParticipant`. `ChatSession` appears nowhere. |
| `FileDecorationProvider` on the sessions list | Dead end. The viewer renders with `IconLabel`, not `ResourceLabels`, so decorations never get consulted. |
| `chatSessionsProvider` proposed API | Allowlisted to four extensions. Governs only sessions your own extension provides. Can't be published. |

The session model has `label`, `status`, `archived` and pin state. That's the entire surface. Nobody built the hook.

It just wasn't a thing anyone needed until you had thirty chats open and no bloody idea which was which.

So this sits next to the real list, reads the same files off disk, and draws them the way you wanted them in the first place. It's a second opinion. The first one was shit.

## What the colours mean

Three signals. They never fight, because they're on different axes. That's basically the whole design.

| Signal | Carries | How it reads |
|---|---|---|
| Hue | Which category | Left stripe plus a wash across the whole row |
| Intensity | Whether it wants you | Resting rows sit at 22%. Attention rows go to 42%. |
| Motion | Whether it's mid-answer | The dot hollows to a ring and breathes. Nothing else in this view moves. |

The left border means exactly one thing: something happened in that session since you last opened it, and it has stopped happening. Attention rows also get max wash, a full-strength dot with a halo, and a heavier title. Nothing else in the view draws a left border, so it can never mean two things at once.

Open the session and it clears, unless the chat is waiting for your answer: that one stays lit until you give it. **Mark all read** turns up in the toolbar only while there's something to mark, because a button that does nothing is just decoration.

First run stamps a baseline timestamp. Without it every session you've ever opened lights up as unread on install day, which is a hell of a way to say hello.

Colour attaches to the category, not the chat. Inside a webview colours are plain CSS, which answers to nobody's palette rules. Twelve curated ones plus a custom hex field.

## Busy is not the same as wanting you

A chat writes to its file the whole time an agent is working in it. Every one of those writes reads as "something happened here", so a session doing exactly what you asked used to sit there lit up like it needed rescuing - which is how you end up ignoring the rows that genuinely do.

Three states, read off the file rather than off a timer:

| State | What it means | Drawn as |
|---|---|---|
| **Working** | A request is open and no result has been written for it | Ring dot, breathing. No border, no bold, resting wash. |
| **Needs input** | That open request is parked on a confirmation | Everything an attention row gets, plus an amber pill |
| **Finished** | The result landed, and you haven't looked since | The attention row, as it always was |

A working session doesn't count towards **Mark all read** either. It isn't unread yet - it hasn't finished saying anything.

### Where the reading comes from

A turn opens when a request is appended to the session file and closes when its result is written. In between, `modelState` gets patched per request:

| `modelState` | Meaning |
|---|---|
| `0` | Running |
| `1` | Completed |
| `2` | Cancelled |
| `3` | Errored |
| `4` | Parked, waiting for you |

`4` is the workbench's own `requestNeedsInput`, the thing behind the **Needs Input** badge on its agents status bar - the same signal, read from the other side of the wall.

Only the patch log tells the truth about it. The whole-session serialiser rewrites both `0` and `4` to `2` on the way out, so a header restored from disk claims every unfinished turn was cancelled.

Two things had to be handled:

A reopened session lies about old turns. Open a chat that's been sitting for months and it re-emits `4` for every request still holding a "Continue to iterate?" widget nobody ever clicked. All of them land after their own result, which is the only thing separating them from a live one. So a state record only counts while a turn is actually open.

A turn left open is not the same as a turn in flight. Close a window mid-answer and the result that would have closed the turn never gets written, so it stays open for good. **Working** only reads as live when the file has also moved inside `chatTags.recentMinutes`. A chat waiting for you writes nothing until you answer, so **Needs input** lasts 12 hours, or `chatTags.recentMinutes` if that is longer.

One limit: a chat that was already mid-answer when the window opened is read from the tail of its file, which covers the common case and not a turn whose opening request is megabytes back. It sorts itself out on the next message either way.

## Which sessions can run things without asking

VS Code lets you set a permission level per chat. Most people set it once, forget which chats they set it on, and then wonder why one of them is merrily running commands.

A row that isn't on the default level gets a small pill next to its title. That's it. Nothing shows on the default level, because a badge that appears on every row is wallpaper.

| Pill | What it means |
|---|---|
| **Allow all** or **Autopilot** | Amber. This chat auto-approves every tool call. |
| **Assisted** | Quiet grey. An LLM judge vets each tool call, and anything it won't approve still comes to you. |

The pill reads the level out of the session file, so it costs nothing and it's right even for chats you set up months ago and haven't opened since.

There's a second pill, **Auto-approving**, for the other way a chat ends up running commands unattended: the **Allow All Commands in this Session** button in a terminal prompt. VS Code keeps that one nowhere - it lives in memory, it vanishes when the window reloads, and nothing on disk says it was switched off. Chat Tags works it out by watching what the chat actually does: a command that ran without asking puts the pill up, and the next one that had to ask takes it down.

If your machine has the auto-approve permission levels locked out by policy, that button is the only route left, and this pill is the only warning you get.

One limit: it shows what the **next** message in that chat will run as, not what the old ones ran as. Change the level today and the pill changes today, even though yesterday's messages ran under the old one.

## What each chat is running on

Off unless you ask for it - **Show model and context**, in the sort menu. Turn it on and each row picks up a small reading at the end of its subtitle: the model that chat is set to, a bar, and how full that model's context window is.

Both numbers come out of the chat's own file. The name is whatever the model picker says, which means a chat set to **Auto** reads *Auto* - the model Auto actually reached for on a given turn is written deep inside the request payload, well past anything worth reading to draw a list. The percentage is the size of the **last prompt sent**, measured against the window that model advertises. It is one prompt, not a running total: it climbs through a turn as tool results pile onto it, and drops back when the conversation gets trimmed.

Past three-quarters full it goes amber, past nine-tenths it goes red. That is the point where a long chat starts quietly dropping its own early history, so you see it on the list instead of discovering it in an answer.

Plenty of chats will show a model and no percentage. Only some providers write a prompt size into the session file at all; where none was ever written, none is invented. The other blank case is a very large session, a file past 256 MB or a rewritten history past 64 MB - it fills in the moment that chat next records a size.

## Ordering and grouping

Two orders, in the sort menu:

| Sort by | Reads |
|---|---|
| Last message | The session file's mtime |
| Created | `creationDate` in the session header |

Both newest first. And they are not the same bloody list: a chat you started in July and picked up yesterday sits at opposite ends of them.

**Group by category** puts a heading above each category's sessions, in whatever order the categories sit in, with everything unassigned dumped under **Uncategorised** at the bottom. Point a session at a category you deleted and it lands there too. Where else would it go.

That order is yours to set. Each row in the **Categories** panel has a handle on the left: drag it, or focus it and use ↑ and ↓, and a line shows the gap the row is about to land in. The same order drives the list in every `⋯` menu, so the categories you reach for most can sit at the top of both.

With the list in groups, a chat moves between them by being dragged there. Pick one up, and the group under the pointer lights up as the place it will land; let go and it belongs to that category. **Uncategorised** is a target like any other, so dragging out is how you take a category off a chat. The **Archived** block is not - archiving is its own thing and lives on the `⋯` menu.

A row still opens the chat when you click it. A press only becomes a drag once the pointer has moved far enough that it cannot have been meant as a click, and the click that would otherwise follow the drop is thrown away - releasing a chat onto a heading should not also fold that heading away.

## Categories on your other machines

With Settings Sync on, categories (name, colour, order) and which chat is in which follow you. Nothing else does: titles, subtitles, archive and read state stay where they are.

| Case | Result |
|---|---|
| Same chat or category changed on two machines | The later change wins |
| Categories made on each machine before syncing | All kept, so two with one name both turn up |
| Machines on different Chat Tags versions | Waits until both match |
| A chat that only exists on one machine | Its category shows only there |

## Selecting more than one

Ctrl-click (⌘-click) rows to tick them, shift-click for a run, or hit the tick that appears on any group heading to take the whole group - collapsed groups included, since the heading knows its chats whether or not their rows are drawn. The heading's box fills in solid when all of a group is ticked and shows a dash when only some of it is.

Ticked rows go a shade of the theme's selection colour and their dot turns square. Shape rather than size, so nothing shifts sideways as rows go in and out of the set, and the row's own signals - the left border, the pills, the category wash - all still read through it.

While anything is ticked, the toolbar is replaced by a bar saying how many, with the actions:

| Button | Does |
|---|---|
| **Archive N** | Archives every ticked chat that isn't already archived |
| **Restore N** | Brings back every ticked chat that is |
| **Clear** | Drops the selection. Escape does the same |

A mixed selection gets both buttons, each counting only the chats it would actually move. Neither appears when it would move nothing. And dragging any ticked row carries the whole set into the group you drop it on, rather than leaving the rest behind.

The `⋯` or right-click menu of a ticked row does the same: a category, **Archive** or **Restore** from there applies to the whole set. **Rename** and **Delete** still act on the one row.

**Archive all…**, in the sort menu and the Command Palette, archives every chat this window lists after asking once. To undo it, tick the **Archived** heading and **Restore N**, with **Show archived** on.

A plain click still opens a chat, and doing that abandons the selection - the same bargain every list on your desktop makes.

## Archiving and deleting

Two completely different things. They work differently.

| | Archive | Delete |
|---|---|---|
| Reversible | Yes | No |
| Touches the session file | No | Yes - removes it |
| Whose state | Chat Tags', seeded once from VS Code's | VS Code's |
| The native list | Unaffected | Session disappears |

### Archive is ours

Archived sessions drop out of the list into a section at the bottom, shown only when **Show archived** is on. Until then a footer counts them - because a hidden session with no visible count is how you end up absolutely certain something ate your chat.

VS Code has its own archived flag, and it is a separate store. Theirs is scoped to one workspace and lives in that workspace's `state.vscdb`; ours is a timestamp in extension state, one flag across every window, same as everything else Chat Tags remembers.

Because nothing reconciles the two, a machine that had done its archiving in the chat view used to show every one of those chats sitting live in this pane. So the first time the pane reads a workspace it takes VS Code's archived flag as a starting point. It runs one way and once per chat: archive something here afterwards and it stays archived, restore it and it stays restored. Nothing is ever written back - the archive API doesn't exist for an extension, and the workbench's own route rejects a local chat outright.

Archived sessions get skipped by the automatic subtitle sweep and don't count towards the unread badge. Something you've put away doesn't get to spend your money or ask for your attention.

### Delete goes through VS Code

Never by deleting the file. The session index lives in workspace storage, and the workbench's own delete returns early on an id it doesn't recognise. Rip the file out from under it and the index keeps an entry pointing at nothing, which is a worse mess than the one you started with.

So delete hands the job to the workbench. It clears any open widget, removes the history entry, deletes both files it knows about, and rewrites the index. It runs its own confirmation dialog - names the session, tells you it can't be undone - so Chat Tags doesn't stack a second one on top of it like some kind of idiot.

The command resolves whether you confirmed or cancelled, so the file on disk is the only evidence of what happened. That goes to the log, and Chat Tags only forgets the session's metadata once the file has actually gone.

## Generated subtitles

A language model can write the second line for you. It can write the title too. Three buttons on every row, and the same three sit in the Command Palette under **Chat Tags**.

What comes back is a status line. "Waiting for API key." "Retrying after request errors." That's it. That's the whole feature.

### Three things it can write

| Button | Reads | Answers |
|---|---|---|
| Clock, on the subtitle | The last request/response pair | Where the session is right now |
| Lines, on the subtitle | The first five messages | What it was asked to do |
| Refresh, on the title | The first five messages | What this chat is even about |

Status decays. Right for something you're still working. Task summary doesn't decay, so it's right for the one you'll come back to in a week and stare at like a stranger's grocery list.

Every message the model sees goes through a boilerplate filter first, so `@agent Try Again`, terminal notifications and bare acknowledgements like `cool` never count towards the five. They're noise wearing a request's clothes.

When the end of a session is nothing but noise, the prompt carries no last request at all. A missing line beats a misleading one. Feed a model `Last request: cool` and it decides the topic is the only thing worth saying, which is exactly how a status line comes back reading like a bloody title.

### Overwriting something you wrote

A generate button sitting over text you typed yourself is dimmer than the others, and it takes two clicks. The first arms it - lights up, stays visible whether or not you're hovering, tooltip flips to *You have customised this subtitle already, confirm regenerate?* The second one fires. It disarms itself after six seconds.

Only hand-written text is guarded. `subtitleSource` and `titleSource` record who wrote each field, so regenerating over a previous generation stays one click, and the automatic sweep skips anything marked `manual` outright.

The armed state lives in the view, not in the session record, so a repaint from the file watcher can't quietly disarm a decision you're halfway through making.

### Renaming a session

Chat Tags never writes to the session file. VS Code holds it open and appends to it. A record written underneath gets clobbered on the next flush, and a half-written line takes the whole session with it. Not worth it for a rename, or for anything else.

So titles live in extension state and get drawn over the top, whether you wrote it or the model did. A dotted underline marks a title as ours rather than the session's own. Clear the field and it drops.

The native Chat list and the editor tab both carry on showing the original. The tab's label comes from the chat model's own title, and `Tab.label` is readonly - there is no API anywhere that lets one extension relabel another's editor. Closing the tab and opening it again just reads the same value back.

### Making a rename stick everywhere

**Rename in VS Code…**, on the row menu, opens the workbench's own rename box with the Chat Tags title already in it. One Enter and it goes through the same call the built-in **Rename** uses, which is what the editor tab, the native list and the session file all read from. Once the chat is saved under that title, the pane drops its own copy, dotted underline and all. Type something different into the box and the pane keeps showing yours.

Two limits.

The box can't be skipped. The only other things that reach that call are a chat slash command registered with the chat registry rather than the command registry, and the agent-host title sync - neither reachable from out here.

And VS Code writes the title into the session file only for a chat it currently has loaded. Rename one that isn't open and the native list and the next tab that opens it both update, while this pane carries on showing what it was showing.

### Which model

The pane lists whatever your window actually offers and defaults to **Automatic**: no selector, then the cheapest family on the table - `mini`, `haiku`, `flash`, `small`, `lite`, `nano`, `turbo`. A subtitle is not worth a frontier model. It's four words.

Pin one and its id goes in `chatTags.subtitleModel`. Ids come and go with whichever provider you're signed into, so a pinned model that's vanished falls back to matching the value as a family name, then to automatic. The picker keeps showing it marked *not available* instead of silently pretending you chose Automatic, because quietly changing your setting behind your back is a shitty thing for software to do.

No models, or consent declined, and the explicit path says so once. The automatic path shuts up for the rest of the window rather than nagging you every sweep.

### What it costs

Off by default. Every generation is a real billable request against whatever provider your window has. Real money. Yours.

| Guard | |
|---|---|
| Manual subtitles | Never overwritten automatically |
| Concurrency | One request at a time, queued |
| Automatic gap | 20 s minimum between automatic generations |
| Scope | Only sessions that moved since this window opened |
| Prompt size | 536 – 2,387 characters across 23 sessions |
| Title generation | Explicit only - never automatic |
| Timeout | 30 s |

The scope rule does the heavy lifting. Without it, flicking `chatTags.autoSubtitle` on would backfill every session on your disk in one enthusiastic go, and you'd find out when the bill landed.

Manual always wins. Edit a generated subtitle and it's yours - `subtitleSource` flips to `manual` and the automatic sweep leaves it alone forever.

A subtitle also remembers which kind it is. Generate a status line and it stays a status line, even where `chatTags.subtitleMode` says `task`. Without that the next sweep quietly rewrites your state line back into a task line and there's nothing on screen to tell you why.

### What leaves your machine

Running a tool call is what you asked for. Handing whatever it touched to a model provider is a second thing entirely, and session files are absolutely full of shit that was never meant to travel.

One real session had a live Vaultwarden token sitting in its tool activity and a password as its last request. Both would have gone out verbatim, to a third party, because a sidebar wanted to write four words about it.

So credentials get masked on the way in:

| Masked | |
|---|---|
| `NAME=value`, `name: value`, `"name": "value"` | where the name is, or ends in, `SESSION`, `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, `CREDENTIAL` |
| Spoken passwords | `pw is …`, `password: …` |
| Vendor-prefixed keys | `sk-`, `ghp_`, `xox…-`, `AKIA` and friends |
| Bearer tokens and `Basic` auth | |
| Passwords in addresses | `scheme://user:password@host`; the user and host stay |
| Private key blocks | header to footer, or whichever half survived |

Deliberately small. A stop on the obvious shapes, not a scanner. It runs on each message before anything is cut from it, and again on the finished prompt so nothing added later slips past it. What it catches becomes `[redacted]`.

Prose you typed is sent as prose you typed. If a session is full of things you wouldn't paste into a stranger's window, leave `chatTags.autoSubtitle` off for it and get on with your day.

## Starting and opening sessions

The `+` in the header starts a new chat. There's no public API for that one either, so it walks a short ladder of workbench commands and writes down which rung stuck. The first one opens a new session as an editor tab, which is where this extension puts everything else anyway.

Clicking a session can rearrange your window. Three modes, in the pane under **When a session is clicked**:

| Mode | Behaviour |
|---|---|
| `activeGroup` | Opens wherever you already are. The default. Moves nothing. |
| `beside` | Splits right the first time, then reuses that group. |
| `dedicatedRight` | Keeps a full-height column on the right and throws every chat into it. |

A new chat lands exactly where a clicked one would, so the `+` obeys this setting instead of dropping a tab wherever the workbench fancied.

A new chat joins the list when you send its first message. VS Code keeps an untouched chat in memory and writes nothing to disk, and this pane reads files off disk - so there is nothing to draw until you type. When the row does appear it takes the selection, so the list matches the chat you are looking at. Open something else while you are typing and your selection stays where you put it.

`dedicatedRight` only rewrites the layout when there isn't already a usable right-hand column, so clicking a session doesn't stomp all over an arrangement you spent ten minutes setting up. The width is `chatTags.dedicatedColumnRatio`.

## Sessions and chat in one pane

The built-in Chat view sets `canMoveView: true`, so you can drag it into the Chat Tags container - sessions above, live chat below, same shape as the built-in dual pane.

Drag the Chat view's title onto the Chat Tags container, or Command Palette → **View: Move View** → Chat → Chat Tags.

What you can't do is render the chat conversation inside this extension's webview. Webviews are sandboxed iframes and workbench UI doesn't project into one. Sharing a container is the actual mechanism, and it's your move to make, not something the extension can declare on your behalf.

## Settings

Everything lives **in the pane**. The view title bar and the Settings UI get nothing. Buttons across the header, one panel open at a time:

| Button | What it does |
|---|---|
| Categories | Opens the category list - order, colour, name, delete |
| `+` | Starts a new chat |
| Sort | Order, grouping, archived |
| Gear | Everything else |
| Logo | **View in Extensions** |

Order and grouping get their own menu instead of a row of radio buttons behind the gear. You flip those several times a session. The stuff behind the gear you set once and forget about.

Whichever panel is open, its button stays lit until you click it again. That's the only way to close it, so it has to read as pressed rather than merely hovered.

The `⋯` button on a row, or right-click, holds the category list, then **Rename in VS Code…**, **Archive** and **Delete…** under a separator. The button opens its menu underneath itself; a right-click opens it under the pointer, where you clicked, and flips it above the pointer when the row you used is near the bottom of the pane. Everything else on a row is its own button, revealed on hover: a pencil and a refresh on the title, a pencil and two generate buttons on the subtitle. They collapse to zero width when you're not hovering, because holding their place cost every title about 60px for absolutely nothing.

Titles and subtitles get edited through their pencils, or by double-clicking the title. Neither is a click target - the whole row opens the session, and an edit affordance covering half the row turned that into a coin flip. Clearing the title field restores the session's own.

| Control | Backed by |
|---|---|
| Category order, colour, name, delete | Extension global state, carried by Settings Sync |
| When a session is clicked | `chatTags.openTarget` |
| Width (dedicated column only) | `chatTags.dedicatedColumnRatio` |
| Bright while active for | `chatTags.activeSeconds` |
| Counts as recent for | `chatTags.recentMinutes` |
| Default mode | `chatTags.subtitleMode` |
| Generate when a session goes quiet | `chatTags.autoSubtitle` |
| Quiet for | `chatTags.subtitleIdleSeconds` |
| Model | `chatTags.subtitleModel` |
| Sort by | `chatTags.sortBy` |
| Group by category | `chatTags.groupBy` |
| Show archived | `chatTags.showArchived` |
| Show model and context | `chatTags.showModel` |

Every one is a real VS Code setting, so the pane and the Settings UI are two windows onto one stored value rather than two stores having an argument about it. Edit either. Where a workspace sets one, the pane writes to the workspace. `chatTags.autoSubtitle` and `chatTags.subtitleModel` are user settings only, so a repository can never switch billable calls on.

## Install

```bash
code --install-extension wulfftech.chat-tags
```

The Chat Tags icon shows up in the activity bar. Every activation writes where it found your sessions to `globalStorage/wulfftech.chat-tags/last-activation.json` - read that first when a window comes up empty, before you start blaming anything else.

## Contributing

Build steps, the probes, the read model internals and every gotcha are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).

Copyright © 2026 WulffTech.

Do what you like with it. Ship a modified version and the source goes with it - that is the whole deal.
