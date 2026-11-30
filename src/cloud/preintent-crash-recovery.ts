import { z } from "zod";
import { officialJobKey } from "./durable-journal.js";
import { candidateIdForSubject, createTrustedApplicationRun,
  type TrustedRunRecord, type VerifiedCandidateProfile,
  type VerifiedOfficialLead } from "./hosted-run-creator.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
export const preIntentCrashRecoveryInput = z.strictObject({
  crashedRunId: uuid, newRunId: uuid,
  acknowledgement: z.literal("Retry this exact job with my approved profile"),
});

/** A stopped pre-intent task cannot reuse its old material owner or action.
 * Create a distinct run with fresh consent; never copy provider tokens, PDF,
 * browser state, reviewed action, or permit from the crashed run. */
export async function createPreIntentCrashRecovery(issuer: string, subjectId: string,
  inputValue: unknown, ports: {
    loadCrashedRun(candidateId: string, runId: string): Promise<{
      candidateId: string; runId: string; subjectId: string; leadId: string;
      profileArtifactId: string; job: { provider: string; employerId: string;
        requisitionId: string };
    }>;
    readSubmission(candidateId: string, job: { provider: string;
      employerId: string; requisitionId: string }): Promise<{ status: string }>;
    verifyLiveLead(leadId: string, job: { provider: string; employerId: string;
      requisitionId: string }, now: Date): Promise<VerifiedOfficialLead>;
    billing: { loadEntitlements(subjectId: string): Promise<readonly unknown[]> };
    loadProfile(candidateId: string, artifactId: string): Promise<VerifiedCandidateProfile | undefined>;
    profileObjectExists(candidateId: string, artifactId: string): Promise<boolean>;
    createOrGet(record: TrustedRunRecord, lead: VerifiedOfficialLead,
      nowEpoch: number, crashFrom: { crashedRunId: string;
        profileArtifactId: string }): Promise<"created" | "existing">;
  }, now = new Date()) {
  const input = preIntentCrashRecoveryInput.parse(inputValue);
  if (input.newRunId === input.crashedRunId) throw new Error("Recovery requires a new run");
  const candidateId = candidateIdForSubject(issuer, subjectId);
  const crashed = await ports.loadCrashedRun(candidateId, input.crashedRunId);
  if (crashed.candidateId !== candidateId || crashed.runId !== input.crashedRunId
    || crashed.subjectId !== subjectId
    || (await ports.readSubmission(candidateId, crashed.job)).status !== "not_started") {
    throw new Error("Pre-intent recovery unavailable");
  }
  const lead = await ports.verifyLiveLead(crashed.leadId, crashed.job, now);
  if (lead.leadId !== crashed.leadId
    || lead.jobKey !== officialJobKey(crashed.job)
    || officialJobKey(lead.job) !== officialJobKey(crashed.job)) {
    throw new Error("Official job changed");
  }
  return createTrustedApplicationRun(issuer, subjectId, {
    runId: input.newRunId, leadId: crashed.leadId,
    profileArtifactId: crashed.profileArtifactId,
    consent: { granted: true, scope: "apply-one-job", policyVersion: "v1" },
  }, { billing: ports.billing, loadLead: async () => lead,
    loadProfile: ports.loadProfile, profileObjectExists: ports.profileObjectExists,
    createOrGet: (record, verifiedLead, nowEpoch) => ports.createOrGet(record,
      verifiedLead, nowEpoch, { crashedRunId: input.crashedRunId,
        profileArtifactId: crashed.profileArtifactId }) }, now);
}
