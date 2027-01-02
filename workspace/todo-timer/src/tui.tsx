/** @jsxImportSource @opentui/solid */
// The todo list of the terminal sidebar. It replaces OpenCode's own list, which has no italics.
import type { TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui";
import type { JSX } from "@opentui/solid";
import { createSignal } from "solid-js";
import { isPaused } from "./timer.ts";

const MARKS: Record<string, string> = { completed: "✓", in_progress: "•" };

function row(api: TuiPluginApi, todo: { status: string; content: string }): JSX.Element {
  const theme = api.theme.current;
  const color = todo.status === "in_progress" ? theme.warning : theme.textMuted;
  const text = isPaused(todo.content) ? <i>{todo.content}</i> : todo.content;
  return (
    <box flexDirection="row" gap={0}>
      <text flexShrink={0} fg={color}>{`[${MARKS[todo.status] ?? " "}] `}</text>
      <text flexGrow={1} wrapMode="word" fg={color}>{text}</text>
    </box>
  );
}

function TodoList(props: { api: TuiPluginApi; sessionID: string }): JSX.Element {
  const [open, setOpen] = createSignal(true);
  // A function child is evaluated again whenever the todos change.
  const content = (): JSX.Element => {
    const todos = props.api.state.session.todo(props.sessionID);
    if (!todos.some((todo) => todo.status !== "completed")) return undefined;
    const foldable = todos.length > 2;
    const arrow = open() ? "▼ " : "▶ ";
    return (
      <box>
        <box flexDirection="row" onMouseDown={() => { if (foldable) setOpen((value) => !value); }}>
          <text fg={props.api.theme.current.text}>{foldable ? arrow : ""}<b>Todo</b></text>
        </box>
        {!foldable || open() ? todos.map((todo) => row(props.api, todo)) : undefined}
      </box>
    );
  };
  // Solid accepts function children, but its element type does not include them.
  return <box>{content as unknown as JSX.Element}</box>;
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 400,
    slots: {
      sidebar_content: (_context, props) => <TodoList api={api} sessionID={props.session_id} />,
    },
  });
};

export default { id: "workspace-todo-timer-tui", tui };
