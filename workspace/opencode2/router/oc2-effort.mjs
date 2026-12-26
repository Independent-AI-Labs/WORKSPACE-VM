// Applies OC_THINKING_EFFORT through the OpenCode 2 API.
//   model    prints provider/model#variant for a one-shot run
//   session  creates or updates a session and prints its ID for the TUI
// Problems are reported on stderr and never block the launch.
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { authHeaders, errorText, waitUntilSettled } from "./oc2-router-lib.mjs"

const ORDER = ["minimal", "low", "medium", "high", "max", "xhigh"]
const SETTLE_MS = 15_000

export function pickVariant(ids, requested) {
  const usable = ids.filter((id) => id !== "off" && id !== "none")
  if (usable.includes(requested)) return requested
  return ORDER.find((id) => usable.includes(id))
}

export function parseModel(spec) {
  const [path, variant] = spec.split("#")
  const slash = path.indexOf("/")
  if (slash <= 0 || slash === path.length - 1) throw new Error(`model must be <provider>/<model>, got ${spec}`)
  return { providerID: path.slice(0, slash), id: path.slice(slash + 1), ...(variant ? { variant } : {}) }
}

function warn(message) {
  process.stderr.write(`[oc2] warning: ${message}\n`)
}

function client(url) {
  const headers = { "content-type": "application/json", ...authHeaders(process.env.OPENCODE_PASSWORD) }
  return async (method, path, body) => {
    const response = await fetch(url + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path.split("?")[0]} returned ${response.status}: ${text.slice(0, 300)}`)
    return text ? JSON.parse(text).data : undefined
  }
}

async function chooseModel(api, { spec, agent, session, effort, directory }) {
  const where = `location[directory]=${encodeURIComponent(directory)}`
  let model = spec ? parseModel(spec) : session?.model
  if (!model) {
    const agents = await api("GET", `/api/agent?${where}`)
    model = agents.find((item) => item.id === (agent ?? session?.agent ?? "build"))?.model
  }
  if (!model) model = await api("GET", `/api/model/default?${where}`)
  if (!model) {
    warn("no model is configured, so no thinking effort was applied")
    return undefined
  }
  const chosen = { id: model.id, providerID: model.providerID }
  if (spec && model.variant) return { ...chosen, variant: model.variant }
  const matches = (item) => item.id === chosen.id && item.providerID === chosen.providerID
  const known = (await api("GET", `/api/model?${where}`)).find(matches)
  const variant = known && pickVariant(known.variants.map((item) => item.id), effort)
  const name = `${chosen.providerID}/${chosen.id}`
  if (!variant) {
    warn(known ? `${name} has no thinking variants` : `${name} is not in the model list; thinking effort not applied`)
    return chosen
  }
  process.stderr.write(`[oc2] thinking effort: ${variant} (${name})\n`)
  return { ...chosen, variant }
}

async function main() {
  const option = { type: "string" }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: option, directory: option, effort: option, model: option, agent: option, session: option,
      continue: { type: "boolean" },
    },
  })
  const { agent, directory, effort } = values
  const api = client(values.url)
  let session
  if (values.session) {
    session = await api("GET", `/api/session/${values.session}`)
  } else if (values.continue) {
    const query = `directory=${encodeURIComponent(directory)}&parentID=null&order=desc&limit=1`
    session = (await api("GET", `/api/session?${query}`))[0]
  }
  const place = session?.location.directory ?? directory
  if (!(await waitUntilSettled(new URL(values.url).port, place, process.env.OPENCODE_PASSWORD, SETTLE_MS))) {
    throw new Error("the server is still loading its configuration")
  }
  const model = await chooseModel(api, { spec: values.model, agent, session, effort, directory: place })
  if (positionals[0] === "model") {
    if (model) process.stdout.write(`${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}\n`)
    return
  }
  if (!session) {
    session = await api("POST", "/api/session", { agent, model, location: { directory } })
  } else {
    if (model) await api("POST", `/api/session/${session.id}/model`, { model })
    if (agent) await api("POST", `/api/session/${session.id}/agent`, { agent })
  }
  process.stdout.write(`${session.id}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    warn(`thinking effort not applied: ${errorText(error)}`)
    process.exitCode = 1
  })
}
