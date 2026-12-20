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
    `busy`, the timer SHALL NOT advance.
11. The plugin SHALL update stored todos through an explicit OpenCode todo
    update endpoint.
12. The installer SHALL build, install, verify, report status, and uninstall the
    plugin release.
13. Tests SHALL cover formatting, matching, rename reset, idle pause, busy
    advance, completed freeze, and persisted updates.

## 3. Acceptance

- `todowrite` writes content with the hourglass prefix.
- A one-minute tick updates stored todo content when active and leaves it
  unchanged when idle beyond 5 minutes.
- OpenCode todo views show the persisted elapsed prefix without UI changes.
