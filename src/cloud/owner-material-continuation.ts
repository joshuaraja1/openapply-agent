import { z } from "zod";
import { officialJobKey, type CommittedProviderMaterialBinding,
  type OfficialJobIdentity } from "./durable-journal.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
class OwnerMaterialDeadlineError extends Error {}

export interface OwnerMaterialContinuationScope {
  candidateId: string; runId: string; leaseToken: string;
  job: OfficialJobIdentity;
}

export interface OwnerMaterialContinuationPorts {
  /** Must derive exact lead and consent from the trusted run ledger. The
   * launcher reserves an exact run/lease task with an idempotent client token. */
  launch(scope: OwnerMaterialContinuationScope, signal: AbortSignal):
    Promise<"started" | "existing" | "capacity_busy" | "stopped">;
  /** Strong read of PROVIDER_INPUTS_CURRENT and the committed attested row.
   * A browser-authored readiness assertion is never accepted. */
  readCommitted(scope: OwnerMaterialContinuationScope, signal: AbortSignal):
    Promise<CommittedProviderMaterialBinding | null>;
  /** Exact owner task status; a stopped task cannot become ready later. */
  taskState(scope: OwnerMaterialContinuationScope, signal: AbortSignal):
    Promise<"running" | "stopped">;
  /** Stop is idempotent and must not return until the exact task is stopped or
   * independently proven absent. Failure propagates, preventing Submit. */
  stop(scope: OwnerMaterialContinuationScope, signal: AbortSignal): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Bounded same-lease join between the queued browser and isolated Fargate
 * material owner. The worker must keep its lease while waiting: releasing it
 * on a pending owner task would fence that task on redelivery. */
export async function waitForOwnerMaterials(scope: OwnerMaterialContinuationScope,
  stillAuthorized: () => Promise<boolean>, ports: OwnerMaterialContinuationPorts,
  options: { maxWaitMs?: number; pollMs?: number } = {}):
    Promise<CommittedProviderMaterialBinding | null> {
  uuid.parse(scope.candidateId);
  uuid.parse(scope.runId);
  uuid.parse(scope.leaseToken);
  officialJobKey(scope.job);
  if (scope.job.provider.toLowerCase() !== "greenhouse") {
    throw new Error("Owner material continuation requires a reviewed Greenhouse job");
  }
  const maxWaitMs = options.maxWaitMs ?? 480_000;
  const pollMs = options.pollMs ?? 5_000;
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > 480_000
    || !Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 30_000) {
    throw new Error("Owner material wait bounds unavailable");
  }
  const startedAt = ports.now();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) return null;
  const deadlineAt = startedAt + maxWaitMs;
  if (!Number.isSafeInteger(deadlineAt)) throw new Error("Owner material deadline unavailable");
  const bounded = async <T>(work: (signal: AbortSignal) => Promise<T>,
    cleanupLimitMs?: number): Promise<T> => {
    const limitMs = cleanupLimitMs ?? deadlineAt - ports.now();
    if (!Number.isFinite(limitMs) || limitMs <= 0) {
      throw new OwnerMaterialDeadlineError("Owner material deadline expired");
    }
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new OwnerMaterialDeadlineError("Owner material deadline expired"));
      }, limitMs);
    });
    try {
      const value = await Promise.race([work(controller.signal), expired]);
      if (cleanupLimitMs === undefined && ports.now() >= deadlineAt) {
        throw new OwnerMaterialDeadlineError("Owner material deadline expired");
      }
      return value;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
  if (!await bounded(() => stillAuthorized())) return null;
  // The launcher may reserve/run ECS successfully and lose its reply. Once an
  // invocation begins, exact-task stop/reconciliation is mandatory on every
  // return path, including a timeout or thrown response.
  let launchAttempted = false;
  let shouldStop = false;
  try {
    launchAttempted = true;
    shouldStop = true;
    const launched = await bounded(signal => ports.launch(scope, signal));
    if (launched === "capacity_busy" || launched === "stopped") {
      shouldStop = false;
      return null;
    }
    while (true) {
      if (!await bounded(() => stillAuthorized())) return null;
      const binding = await bounded(signal => ports.readCommitted(scope, signal));
      if (binding) {
        // The journal transaction repeats every field check before intent.
        return binding;
      }
      if (await bounded(signal => ports.taskState(scope, signal)) === "stopped") return null;
      const elapsed = ports.now() - startedAt;
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= maxWaitMs) return null;
      await bounded(() => ports.sleep(Math.min(pollMs, maxWaitMs - elapsed)));
    }
  } catch (error) {
    if (error instanceof OwnerMaterialDeadlineError) return null;
    throw error;
  } finally {
    // Even after a committed capture, release the material task's staging slot
    // before advancing the browser to Submit intent. A failed/ambiguous stop
    // blocks it; the independent sweeper retains the reserved task fence.
    if (launchAttempted && shouldStop) {
      await bounded(signal => ports.stop(scope, signal), 30_000);
    }
  }
}
