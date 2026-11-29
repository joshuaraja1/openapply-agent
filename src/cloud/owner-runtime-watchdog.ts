import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Leave three minutes before the receipt writer's 900-second maximum for task
 * exit if the independent ECS StopTask watchdog is delayed. This process is PID 1 in
 * the synthetic owner task, not part of a browser worker. */
export const OWNER_PROCESS_LIMIT_MS = 720_000;
const KILL_REAP_LIMIT_MS = 5_000;

export async function runBoundedOwnerChild(entry: string, limitMs = OWNER_PROCESS_LIMIT_MS): Promise<number> {
  if (!Number.isSafeInteger(limitMs) || limitMs < 1 || limitMs > OWNER_PROCESS_LIMIT_MS) {
    throw new Error("Owner runtime limit exceeds the receipt hold budget");
  }
  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, [entry], {
      stdio: "inherit", detached: process.platform !== "win32",
      env: { ...process.env, OPENAPPLY_OWNER_MODE: "synthetic" },
    });
    let timedOut = false;
    let settled = false;
    let reap: ReturnType<typeof setTimeout> | undefined;
    const settle = (error: Error | undefined, code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (reap) clearTimeout(reap);
      if (error) reject(error);
      else resolve(code);
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          settle(error as Error, 124);
          return;
        }
      }
      reap = setTimeout(() => settle(undefined, 124), KILL_REAP_LIMIT_MS);
    }, limitMs);
    child.once("error", error => settle(error, 1));
    child.once("close", code => settle(undefined, timedOut ? 124 : code ?? 1));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.OPENAPPLY_OWNER_MODE !== "synthetic") {
    throw new Error("Trusted owner runtime is not activated");
  }
  const entry = fileURLToPath(new URL("./owner-runtime-probe.js", import.meta.url));
  const exitCode = await runBoundedOwnerChild(entry);
  process.exit(exitCode);
}
