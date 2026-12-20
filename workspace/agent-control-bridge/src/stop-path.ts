import { join } from "node:path";

export function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("agent-control-bridge requires a Unix user id");
  }
  return uid;
}

export function socketDirectory(
  env: NodeJS.ProcessEnv = process.env,
  uid: number = currentUid(),
): string {
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime.length > 0) {
    return join(runtime, "workspace-agent-control-bridge");
  }
  return join("/tmp", `workspace-agent-control-bridge-${uid}`);
}

export function socketPathForPid(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
  uid: number = currentUid(),
): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`agent-control-bridge received an invalid process id: ${String(pid)}`);
  }
  return join(socketDirectory(env, uid), `${pid}.sock`);
}
