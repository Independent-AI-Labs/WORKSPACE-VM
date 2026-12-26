import { loadConfig, parseModelList, saveConfig, configPath } from "./config.js"
import { runMod } from "./remote.js"

function usage(): void {
  process.stdout.write(
    [
      "oc2 moderator CLI",
      "Usage:",
      "  cli.js models set <provider>/<model>[,<provider>/<model>...]",
      "  cli.js replay <router-url> <db> <session>   apply the saved decision again",
      "  cli.js judge <router-url> <db> <session>    ask the model for a new decision",
      "  cli.js status",
    ].join("\n") + "\n",
  )
}

async function main(argv: string[]): Promise<number> {
  const [command, subcommand, value] = argv
  if (command === "models" && subcommand === "set") {
    if (!value) {
      process.stderr.write("models set requires a comma-separated model list\n")
      return 2
    }
    const config = loadConfig()
    config.models = parseModelList(value)
    saveConfig(config)
    process.stdout.write(`moderator models: ${config.models.map((item) => `${item.providerID}/${item.modelID}`).join(",")}\n`)
    return 0
  }
  if ((command === "replay" || command === "judge") && argv.length === 4) {
    const [, url, db, sessionID] = argv
    const decision = await runMod(url, db, sessionID, command === "judge")
    process.stdout.write(`${command}: ${decision}\n`)
    return 0
  }
  if (command === "status") {
    const config = loadConfig()
    process.stdout.write(
      `${JSON.stringify(
        {
          configPath: configPath(),
          models: config.models,
          safeDirectories: config.safeDirectories,
        },
        null,
        2,
      )}\n`,
    )
    return 0
  }
  usage()
  return 2
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`oc2 moderator: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
