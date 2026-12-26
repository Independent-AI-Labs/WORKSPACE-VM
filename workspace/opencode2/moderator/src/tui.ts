import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "workspace-oc2-moderator-tui",
  setup(ctx) {
    ctx.storage.memory("moderator-tui", {
      initial: { sessions: {} as Record<string, string> },
    })
    return () => undefined
  },
})
