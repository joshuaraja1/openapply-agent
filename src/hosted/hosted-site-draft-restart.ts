import type { DynamoSiteConnectIntents } from "../cloud/aws-site-connect-intent.js";
import type { AwsSiteBrowserTasks } from "../cloud/aws-site-browser-tasks.js";
import { saveHostedSiteSession } from "./hosted-site-session-save.js";
import type { SiteBrowserRelayScope } from "./site-browser-relay-http.js";
import type { HostedHandoffState } from "../cloud/hosted-handoff-state.js";
import type { SiteCaptureProof } from "../cloud/site-capture-attestation.js";
import { loadHostedSiteSession } from "../cloud/hosted-site-session-lifecycle.js";

type SavePorts = Parameters<typeof saveHostedSiteSession>[3];
type ExpectedDraft = NonNullable<SavePorts["expectedDraft"]>;

/** Invoked only after the authenticated candidate explicitly chooses Save and
 * restart on the approved posting. Polls reconcile the same successor. */
export async function restartHostedSiteDraft(candidateId: string, handoffId: string,
  ports: Omit<SavePorts, "intents" | "expectedDraft" | "stopOwner" | "capture" | "registry" | "vault">
  & Parameters<typeof loadHostedSiteSession>[1] & {
    registry: SavePorts["registry"];
    vault: SavePorts["vault"];
    intents: SavePorts["intents"] & Pick<DynamoSiteConnectIntents, "read" | "consent" | "beginSavedReplacement">;
    tasks: Pick<AwsSiteBrowserTasks, "launch" | "stop">;
    loadApprovedDraft(candidateId: string, handoffId: string): Promise<ExpectedDraft>;
    captureConsentedDraft(scope: SiteBrowserRelayScope, draft: ExpectedDraft):
      Promise<{ siteCapture: SiteCaptureProof; draftCheckpoint: HostedHandoffState }>;
    clock?: () => Date;
  }): Promise<{ state: "stopping" } | { state: "restarting"; handoffId: string }> {
  const clock = ports.clock ?? (() => new Date());
  const nowEpoch = () => Math.floor(clock().getTime() / 1000);
  await ports.assertCandidateActive(candidateId);
  const expectedDraft = await ports.loadApprovedDraft(candidateId, handoffId);
  const read = () => ports.intents.read(candidateId, handoffId);
  let source = await read();
  if (!source || source.restoreFrom || !source.ownerTaskArn || source.candidateId !== candidateId
    || source.handoffId !== handoffId || new URL(expectedDraft.formUrl).origin !== `https://${source.siteHost}`) {
    throw new Error("Approved browser restart is unavailable");
  }
  const { siteHost, ownerTaskArn } = source;
  if (source.state === "pending" || source.state === "consented") {
    try {
      if (source.state === "pending") await ports.intents.consent(candidateId, handoffId, siteHost, nowEpoch());
      await saveHostedSiteSession(candidateId, handoffId, siteHost, { ...ports, expectedDraft,
        capture: (candidateId, handoffId, siteHost, ownerTaskArn) =>
          ports.captureConsentedDraft({ candidateId, handoffId, siteHost, ownerTaskArn }, expectedDraft),
        async stopOwner(owner, task) {
          if (owner !== candidateId || task !== ownerTaskArn || await ports.tasks.stop({
            candidateId, handoffId, siteHost,
          }, task) !== "stopped") throw new Error("Browser stop is still pending");
        },
      }, clock);
    } catch (error) {
      const after = await read();
      if (after?.state !== "saving" && after?.state !== "saved") throw error;
    }
  }
  source = await read();
  if (source?.state === "saving") {
    const session = await ports.registry.read(candidateId, siteHost);
    if (!session || session.state !== "active" || session.artifactId !== source.artifactId
      || source.ownerTaskArn !== ownerTaskArn || source.siteHost !== siteHost
      || session.expiresAtEpoch <= nowEpoch()
      || await ports.tasks.stop({ candidateId, handoffId, siteHost }, ownerTaskArn) !== "stopped") {
      return { state: "stopping" };
    }
    const checkpoint = await loadHostedSiteSession({ candidateId, siteHost,
      artifactId: session.artifactId, revision: session.revision }, ports, clock);
    if (checkpoint.draft?.sourceHandoffId !== handoffId || checkpoint.draft.sourceTaskArn !== ownerTaskArn) {
      throw new Error("Saved checkpoint does not belong to this browser");
    }
    try {
      await ports.intents.markSaved(candidateId, handoffId, session.artifactId, siteHost, session.revision, nowEpoch());
    } catch (error) {
      if ((await read())?.state !== "saved") throw error;
    }
    source = await read();
  }
  if (!source || source.state !== "saved" || source.ownerTaskArn !== ownerTaskArn
    || source.siteHost !== siteHost || !source.artifactId) throw new Error("Browser save is unavailable");
  await ports.assertCandidateActive(candidateId);
  const session = await ports.registry.read(candidateId, siteHost);
  if (!session || session.state !== "active" || session.artifactId !== source.artifactId
    || session.expiresAtEpoch <= nowEpoch()) throw new Error("Browser checkpoint is no longer active");
  const replacement = await ports.intents.beginSavedReplacement(source, session.revision, nowEpoch());
  if (!replacement.ownerTaskArn) await ports.tasks.launch(replacement, nowEpoch());
  return { state: "restarting", handoffId: replacement.handoffId };
}
