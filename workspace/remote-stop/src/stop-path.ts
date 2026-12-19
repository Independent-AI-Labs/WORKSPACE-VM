import { join } from "node:path";

export function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("remote-stop requires a Unix user id");
  }
  return uid;
}

export function socketDirectory(
  env: NodeJS.ProcessEnv = process.env,
  uid: number = currentUid(),
): string {
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime !== undefined && runtime.length > 0) {
    return join(runtime, "workspace-oc-stop");
  }
  return join("/tmp", `workspace-oc-stop-${uid}`);
}

export function socketPathForPid(
  pid: number,
  env: NodeJS.ProcessEnv = process.env,
  uid: number = currentUid(),
): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`remote-stop received an invalid process id: ${String(pid)}`);
  }
  return join(socketDirectory(env, uid), `${pid}.sock`);
}
