/** @jsxImportSource @opentui/solid */
import type { JSX } from "@opentui/solid";
import type { TuiPluginApi, TuiSlotContext, TuiTheme } from "@opencode-ai/plugin/tui";
import { createMemo, Show } from "solid-js";
import { sidebarStatusLine } from "./tui-status.ts";

function SidebarTitle(props: { api: TuiPluginApi; theme: TuiTheme; title: string; sessionID: string }): JSX.Element {
  const theme = () => props.theme.current;
  const status = createMemo(() => props.api.state.session.status(props.sessionID));
  const reasoning = createMemo(() => props.api.state.session.get(props.sessionID)?.tokens?.reasoning ?? 0);
  const statusLine = createMemo(() => sidebarStatusLine(status(), reasoning()));
  return (
    <box flexDirection="column" paddingRight={1}>
      <text fg={theme().text}>
        <b>{props.title}</b>
      </text>
      <text fg={theme().textMuted}>{props.sessionID}</text>
      <Show when={statusLine()}>
        <text fg={theme().textMuted}>{statusLine()}</text>
      </Show>
    </box>
  );
}

export function renderSidebarTitle(
  api: TuiPluginApi,
  ctx: TuiSlotContext,
  props: { session_id: string; title: string },
): JSX.Element {
  return <SidebarTitle api={api} theme={ctx.theme} title={props.title} sessionID={props.session_id} />;
}
