# REQ-OPENCODE-TODO-TIMER: OpenCode TODO elapsed timer

## 1. Purpose

Prefix elapsed active time on every todo in the OpenCode todo list.

## 2. Requirements

1. The timer SHALL persist its prefix in todo content so every todo view shows it.
2. The prefix SHALL use an hourglass emoji, duration, and diamond marker:
   `⏳15m ⋄ TODO text`.
3. Durations SHALL use `m`, `h`, and `d` units and omit zero units:
   `0m`, `15m`, `1h 15m`, `2d 1h`.
4. Todo matching SHALL ignore the elapsed prefix, older bracketed prefix, or older suffix.
5. A new todo name SHALL be a new requirement and start at `0m`.
6. A matching todo name SHALL keep its accumulated elapsed time.
7. Completed and cancelled todos SHALL freeze at their final elapsed time.
8. The timer SHALL advance once per elapsed minute while the session is active.
9. A session SHALL be active when its status is `busy`, or when its newest
   message is no older than 5 minutes.
10. When the newest message is older than 5 minutes and the session is not
    `busy`, the timer SHALL NOT advance. Open todos SHALL then read
    `⏳15m [PAUSED] ⋄ TODO text`, and their whole row SHALL be italic in the
    terminal sidebar and in the portal.
11. The paused mark SHALL go away as soon as the session is `busy` again.
12. The plugin SHALL save times through the session router, because OpenCode has
    no request that updates todos. A save SHALL change only the time, and SHALL
    NOT overwrite a newer list from the agent.
13. Every connected client SHALL show a new time without a reload.
14. A reply that does not confirm the save SHALL be reported as a failure.
15. The installer SHALL build, install, verify, report status, and uninstall the
    plugin release.
16. Tests SHALL cover formatting, matching, rename reset, pause and resume, busy
    advance, completed freeze, and persisted updates.

## 3. Acceptance

- `todowrite` writes content with the hourglass prefix.
- A one-minute tick updates stored todo content when active and marks open todos
  as paused when idle beyond 5 minutes.
- Open terminal and portal clients show each new time within the minute.
