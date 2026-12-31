"""Shows OpenCode sessions and restarts idle ones. Never interrupts running work."""

from __future__ import annotations

import argparse
import shlex
import sys
import time
from collections.abc import Sequence
from typing import NamedTuple

from workspace.cli.oc_sessions import (
    HOST,
    LEFT_ALONE,
    OC2,
    Outcome,
    Router,
    Session,
    Snapshot,
    collect,
    restart_router,
    restart_session,
)

WATCH_SECONDS = 5
TITLE_WIDTH = 40
SOURCE_WIDTH = 12
MINUTE = 60
HOUR = 60 * MINUTE
DAY = 24 * HOUR
STATE_TEXT = {"waiting": "waiting for you"}
HEADER = ("SOURCE", "DATABASE", "SESSION", "STATE", "PID", "UP", "MEM", "CLIENTS")


class Unit(NamedTuple):
    """What one restart stops: one session, or a router with all of its sessions."""

    router: Router
    sessions: list[Session]
    whole: bool

    @property
    def key(self) -> tuple[str, str, str, str]:
        session = "" if self.whole else self.sessions[0].session_id
        return (self.router.source, self.router.kind, self.router.db, session)

    @property
    def idle(self) -> bool:
        return all(session.state == "idle" for session in self.sessions)

    @property
    def own(self) -> bool:
        return self.router.self_ if self.whole else self.sessions[0].self_

    @property
    def label(self) -> str:
        if self.whole:
            count = len(self.sessions)
            return f"router {self.router.source}/{self.router.db} ({count} sessions)"
        session = self.sessions[0]
        return f"{session.session_id} {(session.title or '')[:TITLE_WIDTH]}".strip()


def _duration(seconds: int) -> str:
    if seconds >= DAY:
        return f"{seconds // DAY}d{seconds % DAY // HOUR}h"
    if seconds >= HOUR:
        return f"{seconds // HOUR}h{seconds % HOUR // MINUTE}m"
    return f"{seconds // MINUTE}m"


def _row(router: Router, session: Session) -> tuple[str, ...]:
    state = STATE_TEXT.get(session.state, session.state)
    return (
        router.source[-SOURCE_WIDTH:],
        router.db,
        session.session_id,
        f"{state} (this one)" if session.self_ else state,
        str(session.pid),
        _duration(session.uptime_seconds),
        f"{session.rss_kb // 1024}M",
        str(router.clients),
        (session.title or session.detail or "")[:TITLE_WIDTH],
    )


def render(snapshot: Snapshot) -> str:
    rows = [
        _row(router, item) for router in snapshot.routers for item in router.sessions
    ]
    table = [(*HEADER, "TITLE"), *rows]
    widths = [max(len(row[index]) for row in table) for index in range(len(table[0]))]
    lines = [
        "  ".join(
            cell.ljust(width) for cell, width in zip(row, widths, strict=True)
        ).rstrip()
        for row in table
    ]
    lines.append("")
    lines.append(
        f"{len(rows)} sessions, {len(snapshot.routers)} routers, "
        f"{len(snapshot.terminals)} attached terminals"
    )
    if snapshot.unmanaged:
        lines.append("Servers without a listed router (never restarted here):")
        for item in snapshot.unmanaged:
            up = _duration(item.uptime_seconds)
            lines.append(f"  pid {item.pid}, up {up}: {item.command}")
    lines += [f"Problem: {problem}" for problem in snapshot.problems]
    return "\n".join(lines)


def select(snapshot: Snapshot, args: argparse.Namespace) -> list[Unit]:
    """Old routers cannot restart one session, so their sessions form one unit."""
    units = []
    for router in snapshot.routers:
        if router.problem or (args.db and router.db not in args.db):
            continue
        wanted = args.session or [item.session_id for item in router.sessions]
        chosen = [item for item in router.sessions if item.session_id in wanted]
        if args.session and not chosen:
            continue
        if args.routers or not router.can_restart:
            units.append(Unit(router, router.sessions, whole=True))
        else:
            units += [Unit(router, [item], whole=False) for item in chosen]
    return units


def _covers_unnamed(unit: Unit, args: argparse.Namespace) -> bool:
    """True when this unit also holds sessions that --session left out."""
    if not args.session:
        return False
    return any(item.session_id not in args.session for item in unit.sessions)


def _open_command(router: Router, session: Session) -> str:
    program = "oc2" if router.kind == "oc2" else "oc"
    command = f"{program} --db {shlex.quote(router.db)} --session {session.session_id}"
    if session.directory:
        command = f"cd {shlex.quote(session.directory)} && {command}"
    if router.source in (HOST, OC2):
        return command
    return f"vm shell {router.source}, then: {command}"


def _print_unfinished(units: Sequence[Unit]) -> None:
    for unit in units:
        print(f"- {unit.label}")
        for session in unit.sessions:
            if session.state == "idle":
                continue
            state = STATE_TEXT.get(session.state, session.state)
            reason = f" ({session.detail})" if session.detail else ""
            print(f"    {session.session_id}: {state}{reason}")
            print(f"    open: {_open_command(unit.router, session)}")


def _restart(unit: Unit) -> Outcome:
    try:
        if unit.whole:
            return restart_router(unit.router)
        return restart_session(unit.router, unit.sessions[0])
    except RuntimeError as exc:
        return Outcome(result="failed", detail=str(exc))


class Run:
    """One restart run with its results."""

    def __init__(self) -> None:
        self.restarted = 0
        self.failed = 0

    def restart_idle(self, units: Sequence[Unit]) -> list[Unit]:
        """Restart the idle units and return those that still have work."""
        left = []
        for unit in units:
            if not unit.idle:
                left.append(unit)
                continue
            outcome = _restart(unit)
            detail = f": {outcome.detail}" if outcome.detail else ""
            print(f"{outcome.result}: {unit.label}{detail}", flush=True)
            if outcome.result == "restarted":
                self.restarted += 1
            elif outcome.result == "busy":
                left.append(unit)
            else:
                self.failed += 1
        return left

    def finish(self, left: int) -> int:
        print(f"\n{self.restarted} restarted, {left} left alone, {self.failed} failed")
        if self.failed:
            return 1
        return LEFT_ALONE if left else 0


def _ask(prompt: str) -> str:
    try:
        return input(prompt).strip().lower()
    except EOFError:
        print()
        return "s"


def _guide(run: Run, left: list[Unit], args: argparse.Namespace) -> list[Unit]:
    """Wait for the user to pause running sessions, and restart each idle one."""
    while left:
        print(f"\n{len(left)} still have work or an unknown state:")
        _print_unfinished(left)
        answer = _ask(
            "Finish or pause these yourself, "
            "then press Enter to check again, or s to skip: "
        )
        if answer == "s":
            break
        if answer:
            continue
        keys = {unit.key for unit in left}
        found = [
            unit for unit in select(collect(args.source), args) if unit.key in keys
        ]
        missing = keys - {unit.key for unit in found}
        # A session without a server starts a new one at its next request.
        for unit in left:
            if unit.key in missing:
                print(f"no longer running: {unit.label}")
        left = run.restart_idle(found)
    return left


def restart(args: argparse.Namespace) -> int:
    snapshot = collect(args.source)
    print(render(snapshot))
    chosen = select(snapshot, args)
    if not chosen:
        print("\nNothing matches.")
        return 1 if args.db or args.session else 0
    kept = [unit for unit in chosen if unit.own or _covers_unnamed(unit, args)]
    units = [unit for unit in chosen if unit not in kept]
    print()
    for unit in kept:
        reason = "this command runs inside it" if unit.own else "its old router would"
        reason += "" if unit.own else " also stop sessions you did not name; use --db"
        print(f"Left alone: {unit.label}: {reason}")
    idle = [unit for unit in units if unit.idle]
    active = [unit for unit in units if not unit.idle]
    if active:
        print(f"Warning: {len(active)} have responses in flight or an unknown state.")
        _print_unfinished(active)
    print(f"Ready to restart: {len(idle)}")
    for unit in idle:
        print(f"- {unit.label}")
    if args.dry_run:
        return 0
    interactive = sys.stdin.isatty()
    if idle and interactive and _ask("Restart these now? [y/N] ") not in ("y", "yes"):
        print("Nothing was restarted.")
        return LEFT_ALONE
    run = Run()
    left = run.restart_idle(units)
    if interactive and not args.idle_only:
        left = _guide(run, left, args)
    return run.finish(len(left) + len(kept) + len(snapshot.problems))


def status(args: argparse.Namespace) -> int:
    while True:
        snapshot = collect(args.source)
        if args.json:
            print(snapshot.model_dump_json(by_alias=True, indent=2))
            return 0
        if not args.watch:
            print(render(snapshot))
            return 0
        print(f"\033[2J\033[H{render(snapshot)}", flush=True)
        time.sleep(WATCH_SECONDS)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="oc-sessions", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    show = commands.add_parser("status", help="show every session")
    output = show.add_mutually_exclusive_group()
    output.add_argument("--watch", action="store_true", help="refresh every 5 seconds")
    output.add_argument("--json", action="store_true", help="print JSON")
    show.set_defaults(run=status)
    boot = commands.add_parser(
        "restart",
        help="restart idle sessions, then wait for you to pause the others",
        epilog="exit codes: 0 done, 1 failed, 3 some were left alone",
    )
    boot.add_argument("--db", action="append", help="only this database (repeatable)")
    boot.add_argument(
        "--session", action="append", help="only this session (repeatable)"
    )
    boot.add_argument("--idle-only", action="store_true", help="do not wait for others")
    boot.add_argument("--routers", action="store_true", help="also restart the routers")
    boot.add_argument("--dry-run", action="store_true", help="change nothing")
    boot.set_defaults(run=restart)
    for command in (show, boot):
        command.add_argument("--source", help="host, oc2 or a VM name")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        return int(args.run(args))
    except (RuntimeError, ValueError) as exc:
        print(f"oc-sessions: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
