import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, "package.json"), "utf8"))
const cliVersion = manifest.dependencies["@opencode/cli"]
const platform = process.platform
const arch = process.arch
const binaryName = platform === "win32" ? "opencode.exe" : "opencode"
const platforms = { linux: "linux", darwin: "darwin", win32: "windows" }
const tried = []
const candidates = []
for (const suffix of ["", "-baseline", "-musl", "-baseline-musl"]) {
  candidates.push(`@opencode/cli-${platforms[platform]}-${arch}${suffix}`)
}
for (const candidate of candidates) {
  const modulePath = join(here, "node_modules", candidate)
  const packagePath = join(modulePath, "package.json")
  if (!existsSync(packagePath)) {
    tried.push(packagePath)
    continue
  }
  const metadata = JSON.parse(readFileSync(packagePath, "utf8"))
  if (metadata.version !== cliVersion) {
    throw new Error(`${candidate} is ${metadata.version}; expected ${cliVersion}`)
  }
  const binary = join(modulePath, "bin", binaryName)
  if (!existsSync(binary)) {
    tried.push(binary)
    continue
  }
  process.stdout.write(resolve(binary))
  process.exit(0)
}
throw new Error(
  `OpenCode 2 binary not found for ${platform}-${arch} at ${cliVersion}. ` +
    `Run: npm install --prefix ${here} --ignore-scripts. Tried: ${tried.join(", ")}`,
)
