# SPEC-OPENCODE-TODO-TIMER: OpenCode TODO elapsed timer

## 1. Plugin

Package: `workspace/todo-timer/`.

Files:

```text
src/server.ts       OpenCode server plugin entry
src/plugin.ts       todo hook, tick scheduler, session state
src/timer.ts        timer parsing, matching, duration formatting
src/router.ts       saves times through the session router
src/tui.tsx         todo list of the terminal sidebar
tests/timer.test.ts
tests/plugin.test.ts
tests/router.test.ts
scripts/test.sh
```

Plugin id: `workspace-todo-timer`.

Installed entry: `$XDG_CONFIG_HOME/opencode/plugins/todo-timer.js`.

Release state: `$XDG_CONFIG_HOME/opencode/plugins/.todo-timer/`.

## 2. Content Format

Stored todo content:

```text
⏳15m ⋄ TODO text
⏳15m [PAUSED] ⋄ TODO text
```

The hourglass is `U+23F3` and the diamond separator is `U+22C4`.

Duration formatting uses largest nonzero units:

- `0m`
- `15m`
- `1h 15m`
- `2d 1h`
- `2d 1h 15m`

Existing punctuation is preserved. Older bracketed prefix and trailing suffix
formats are accepted for migration.

Timer parsing matches `⏳<duration> ⋄` at the start, or older `[⏳<duration>]`
prefix or suffix. Matching base text strips the timer and ignores one trailing
period.

## 3. Tracking

State is per session and keyed by normalized todo text.

- First sighting of a normalized name starts at `0m`.
- A matching normalized name keeps its accumulated minutes.
- A different normalized name starts at `0m`.
- Completed and cancelled todos freeze.
- Reopening a completed or cancelled matching name resumes from its stored
  elapsed minutes.
- The persisted timer prefix also recovers elapsed minutes after restart.

## 4. Hooks

### 4.1 `tool.execute.before`

For `todowrite` only:

1. Read `output.args.todos`.
2. Normalize each todo content string.
3. Merge per-session timer entries by normalized text.
4. Prefix the hourglass timer and diamond separator before the tool persists todos.

Invalid or non-array todo payloads are left for the built-in tool validator.

### 4.2 `event`

The plugin listens for session events:

- `session.status` with `busy` sets the session active and clears the paused mark
  at once, without adding a minute.
- `session.status` with `idle` clears busy state.
- Any event with a session id registers that session for minute ticks.

The session of the server itself is registered at startup.

### 4.3 Minute tick

Every 60 seconds, for each registered session:

1. Read current todos and messages through the plugin client.
2. Select the newest message timestamp (`max(info.time.created)`).
3. Active when status is `busy` or newest message age is at most 5 minutes.
4. When active, increment every non-frozen todo by one minute.
5. When inactive, do not increment, and mark every non-frozen todo `[PAUSED]`.
6. Format all todo content with the hourglass prefix.
7. Save changed todos through the session router.

## 5. Saving And Display

OpenCode has only `GET /session/:sessionID/todo`. It answers a `PUT` with its web
page and status 200, so the plugin accepts only JSON replies.

The plugin sends changes to `POST /__oc/todo-times` of the session router, see
`SPEC-OPENCODE-SESSION-OWNERS.md` section 4.3. It reads the router's port from
the registry for every save, because a restarted router can have another port.
Without a router, times change only when the agent writes the list.

The router sends `todo.updated` to every client, so open lists change at once.
Todo tool results in the message history keep the times of their call.

- Terminal: `src/tui.tsx` draws the sidebar list with paused rows in italics. It
  replaces the built-in `internal:sidebar-todo`, which `tui.json` turns off under
  `plugin_enabled`.
- Portal: `src/lib/oc-markdown-enhance.ts` in WORKSPACE-PORTAL makes paused rows
  italic in OpenCode's web app.

## 6. Installer

Script: `workspace/scripts/install-todo-timer`.

Commands:

```text
install | verify | status | uninstall
```

Install:

- installs dependencies with `npm ci --ignore-scripts`,
- runs `npm run build`,
- creates a checksum release directory,
- verifies `server.js`, `plugin.js`, `timer.js`, `router.js`, `tui.js`, and
  `package.json`,
- imports `server.js` and checks plugin id `workspace-todo-timer`,
- activates through atomic symlink replacement,
- creates `$XDG_CONFIG_HOME/opencode/plugins/todo-timer.js` and
  `$XDG_CONFIG_HOME/opencode/tui-plugins/todo-timer-tui.js`,
- lists the terminal plugin in `tui.json` and turns off the built-in list.

Verify compares source dist and package metadata with the active release.

Status reports active release, entry, and source drift.

Uninstall removes only the todo-timer symlinks, its `tui.json` entries and the
release state. The built-in terminal list is then on again.

Make targets:

```text
install-todo-timer verify-todo-timer status-todo-timer uninstall-todo-timer
test-todo-timer
```

## 7. Tests

Timer tests cover duration formatting, prefix formatting, timer parsing, matching
normalization, and frozen status.

Plugin tests cover:

- `todowrite` rewrite to `⏳0m ⋄`,
- matching-name continuity,
- renamed todo reset to zero,
- active minute increment,
- paused mark after 5 minutes without busy status, and its removal on resume,
- recent-message activity,
- busy activity with old messages,
- completed freeze,
- newest-message timestamp selection.

Router link tests cover the request, HTML replies and error replies.
`tests/unit/scripts/test_oc_router_todos.py` covers the endpoint on a real router.
`tests/integration/test_todo_timer_deployment.py` covers the installer.
