import { readFile, rename, writeFile } from "node:fs/promises";

const [configPath, pluginPath, mode = "ensure"] = process.argv.slice(2);
if (!configPath || !pluginPath) {
  console.error("usage: moderator_tui_config.mjs <tui.json> <plugin path> [ensure|check|remove]");
  process.exit(1);
}

function stripComments(input) {
  let output = "";
  let index = 0;
  let inString = false;
  let escaped = false;
  while (index < input.length) {
    const char = input[index];
    const next = input[index + 1];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      index += 1;
      continue;
    }
    if (char === "\"") {
      inString = true;
      output += char;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < input.length && input[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < input.length && !(input[index] === "*" && input[index + 1] === "/")) index += 1;
      index += 2;
      continue;
    }
    output += char;
    index += 1;
  }
  return removeTrailingCommas(output);
}

function removeTrailingCommas(input) {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") {
      inString = true;
      output += char;
      continue;
    }
    if (char === ",") {
      let cursor = index + 1;
      while (cursor < input.length && /\s/.test(input[cursor])) cursor += 1;
      if (input[cursor] === "}" || input[cursor] === "]") continue;
    }
    output += char;
  }
  return output;
}

function pluginSpec(entry) {
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry) && typeof entry[0] === "string") return entry[0];
  return undefined;
}

let parsed;
try {
  parsed = JSON.parse(stripComments(await readFile(configPath, "utf8")));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  parsed = { $schema: "https://opencode.ai/tui.json", plugin: [] };
}
if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
  throw new Error(`tui config must be an object: ${configPath}`);
}
if (parsed.plugin === undefined) parsed.plugin = [];
if (!Array.isArray(parsed.plugin)) {
  throw new Error(`tui config plugin field must be an array: ${configPath}`);
}
const present = parsed.plugin.some((entry) => pluginSpec(entry) === pluginPath);
if (mode === "check") {
  if (!present) {
    console.error(`tui config does not list moderator plugin: ${configPath}`);
    process.exit(1);
  }
  process.exit(0);
}
if (mode === "remove") {
  if (!present) process.exit(0);
  parsed.plugin = parsed.plugin.filter((entry) => pluginSpec(entry) !== pluginPath);
} else if (mode === "ensure") {
  if (!present) parsed.plugin.push(pluginPath);
} else {
  throw new Error(`unknown mode: ${mode}`);
}
const temporary = `${configPath}.tmp-${process.pid}`;
await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
await rename(temporary, configPath);
