import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());

/** Owner capture must have a hard runtime at or below 900 seconds before this
 * recovery schedule can be enabled. The extra minute covers completion lag. */
export const PROVIDER_ATTEMPT_HOLD_SECONDS = 960;
export const PROVIDER_RECOVERY_PARTITION = "PROVIDER_DUE";

export function providerAttemptKey(candidateId: string, runId: string,
  attestationId: string) {
  return { pk: `CANDIDATE#${uuid.parse(candidateId)}`,
    sk: `PROVIDER_INPUTS_ATTEMPT#${uuid.parse(runId)}#${uuid.parse(attestationId)}` };
}
