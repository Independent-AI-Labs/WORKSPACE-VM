"""Routers and servers get a port that their clients can use."""

from __future__ import annotations

import json
import subprocess
from typing import Any

from tests.unit.scripts.test_oc_router_restart import NODE, SCRIPTS

PORT_ATTEMPTS = 3


def _node(body: str) -> dict[str, Any]:
    module = (SCRIPTS / "oc-router-http.mjs").as_uri()
    script = f"""
import net from 'node:net'
import {{ allocatePort, withFreePort }} from '{module}'
{body}
"""
    output = subprocess.check_output(
        [str(NODE), "--input-type=module", "-e", script], text=True, timeout=30
    )
    result: dict[str, Any] = json.loads(output)
    return result


def test_ports_that_fetch_refuses_are_not_used() -> None:
    result = _node("""
const refused = [3659, 5061, 6000, 10080]
const causes = []
for (const port of refused) {
  const request = fetch(`http://127.0.0.1:${port}/`)
  await request.catch((err) => causes.push(err.cause.message))
}
const offered = [...refused]
const address = net.Server.prototype.address
net.Server.prototype.address = function () {
  return offered.length > 0 ? { port: offered.shift() } : address.call(this)
}
const port = await allocatePort()
const ok = !refused.includes(port)
console.log(JSON.stringify({ causes, left: offered.length, ok }))
""")
    assert result == {"causes": ["bad port"] * 4, "left": 0, "ok": True}


def test_only_a_port_taken_by_another_program_is_replaced() -> None:
    result = _node("""
const ended = () => Object.assign(new Error('ended'), { exited: true })
const take = (port) =>
  new Promise((done) => net.createServer().listen(port, '127.0.0.1', done))
async function run(start) {
  const ports = []
  const outcome = await withFreePort(async (port) => {
    ports.push(port)
    return start(port, ports.length)
  }).catch((err) => err.message)
  return { outcome, tries: new Set(ports).size }
}
const once = await run(async (port, count) => {
  if (count > 1) return 'started'
  await take(port)
  throw ended()
})
const always = await run(async (port) => {
  await take(port)
  throw ended()
})
const crash = await run(async () => {
  throw ended()
})
const running = await run(async (port) => {
  await take(port)
  throw new Error('rejected')
})
console.log(JSON.stringify({ once, always, crash, running }))
process.exit(0)
""")
    assert result == {
        "once": {"outcome": "started", "tries": 2},
        "always": {"outcome": "ended", "tries": PORT_ATTEMPTS},
        "crash": {"outcome": "ended", "tries": 1},
        "running": {"outcome": "rejected", "tries": 1},
    }
