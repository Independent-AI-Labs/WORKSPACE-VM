# SPEC-OPENCODE-TODO-TIMER: OpenCode TODO elapsed timer

## 1. Plugin

Package: `workspace/todo-timer/`.

Files:

```text
src/server.ts       OpenCode server plugin entry
src/plugin.ts       todo hook, tick scheduler, session state
src/timer.ts        timer parsing, matching, duration formatting
tests/timer.test.ts
tests/plugin.test.ts
scripts/test.sh
```

Plugin id: `workspace-todo-timer`.

Installed entry: `$XDG_CONFIG_HOME/opencode/plugins/todo-timer.js`.

Release state: `$XDG_CONFIG_HOME/opencode/plugins/.todo-timer/`.

## 2. Content Format

Stored todo content:

```text
⏳15m ⋄ TODO text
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

- `session.status` with `busy` sets the session active.
- `session.status` with `idle` clears busy state.
- Any event with a session id registers that session for minute ticks.

### 4.3 Minute tick

Every 60 seconds, for each registered session:

1. Read current todos and messages through the plugin client.
2. Select the newest message timestamp (`max(info.time.created)`).
3. Active when status is `busy` or newest message age is at most 5 minutes.
4. When active, increment every non-frozen todo by one minute.
5. When inactive, do not increment.
6. Format all todo content with the hourglass prefix.
7. Persist changed todos through the todo update endpoint.

## 5. OpenCode Todo Update Endpoint

The plugin API exposes only todo reads from the client. OpenCode adds an explicit
server endpoint:

```text
PUT /session/:sessionID/todo
{ "todos": Todo.Info[] }
```

The handler checks the session exists, calls `Todo.Service.update`, and returns
the updated todo list through `Todo.Service.get`.

HTTP API group and handler changes stay in:

- `projects/TOOLS/opencode/packages/opencode/src/server/routes/instance/httpapi/groups/session.ts`
- `projects/TOOLS/opencode/packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts`

The client SDK is regenerated from `projects/TOOLS/opencode/packages/client`.

No OpenCode UI changes are required because todo views read persisted content.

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
- verifies `server.js`, `plugin.js`, `timer.js`, and `package.json`,
- imports `server.js` and checks plugin id `workspace-todo-timer`,
- activates through atomic symlink replacement,
- creates `$XDG_CONFIG_HOME/opencode/plugins/todo-timer.js`.

Verify compares source dist and package metadata with the active release.

Status reports active release, entry, and source drift.

Uninstall removes only the todo-timer symlink and release state.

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
- idle pause after 5 minutes without busy status,
- recent-message activity,
- busy activity with old messages,
- completed freeze,
- newest-message timestamp selection.

OpenCode typecheck validates the new endpoint and regenerated client.
