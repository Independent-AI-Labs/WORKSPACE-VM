import type { Hooks, Plugin, PluginInput } from "@opencode-ai/plugin";
import { createTodoTimer, type TimerClient } from "./plugin.ts";
import { routerLink } from "./router.ts";

export default {
  id: "workspace-todo-timer",
  server: (async (input: PluginInput) => {
    const timer = createTodoTimer({
      client: input.client as unknown as TimerClient,
      ...routerLink(input.directory),
    });
    const hooks: Hooks = {
      event: async (incoming) => {
        timer.hooks.event(incoming as unknown as Parameters<typeof timer.hooks.event>[0]);
      },
      "tool.execute.before": async (hookInput, output) => {
        await timer.hooks["tool.execute.before"](
          { sessionID: hookInput.sessionID, args: output.args as Record<string, unknown> },
          { args: output.args as Record<string, unknown> },
        );
      },
      dispose: async () => {
        await timer.hooks.dispose();
      },
    };
    return hooks;
  }) satisfies Plugin,
};
