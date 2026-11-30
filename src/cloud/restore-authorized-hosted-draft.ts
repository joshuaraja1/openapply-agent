import { isDeepStrictEqual } from "node:util";
import type { BrowserSnapshot } from "../browser/actions.js";
import type { OfficialJobIdentity } from "./durable-journal.js";
import { restoreApprovedHandoffTextEdits } from "./handoff-text-edits.js";
import { decodeHostedHandoff, encodeHostedHandoff, type HostedHandoffState } from "./hosted-handoff-state.js";
import { loadHostedSiteSession, type SiteSessionBinding } from "./hosted-site-session-lifecycle.js";
import { siteSessionHandoff, type HostedSiteSession } from "./hosted-site-session.js";

type SiteSessionPorts = Parameters<typeof loadHostedSiteSession>[1];
type AuthorizedRestoreBrowser = {
  /** The provider adapter checks its signed-in indicator on the exact form. */
  openForm(url: string): Promise<{ authenticated: boolean; snapshot: BrowserSnapshot }>;
  fillText(ref: string, value: string): Promise<BrowserSnapshot>;
  close(): Promise<void>;
};

/** Pre-submit recovery. The task must already be in its private network with
 * a reviewed provider-specific egress fence. No browser or credential state
 * is created unless the original application and active site session match. */
export async function restoreAuthorizedHostedDraft(input: {
  session: SiteSessionBinding;
  sourceRunId: string;
  job: OfficialJobIdentity;
  expectedFormUrl: string;
  resumeSha256: string;
}, ports: SiteSessionPorts & {
  loadDraft?(): Promise<HostedHandoffState>;
  /** Verify ECS stopped the exact source task and return the attested current task ARN. */
  requireReplacementTask?(sourceTaskArn: string): Promise<string>;
  /** Must check the current task lease, approved source/replacement linkage,
   * current job identity, account status and absence of final submit intent. */
  assertPreSubmitRestoreAllowed(): Promise<void>;
  openFencedBrowser(browserState: HostedSiteSession["browserState"]): Promise<AuthorizedRestoreBrowser>;
  clock?: () => Date;
}): Promise<"restored" | "reauthentication-required"> {
  const now = ports.clock ?? (() => new Date());
  await ports.assertPreSubmitRestoreAllowed();
  const { session } = input;
  const active = await loadHostedSiteSession(session, ports, now);
  if (active.draft) {
    const source = active.draft.sourceTaskArn;
    const replacement = await ports.requireReplacementTask?.(source);
    if (!replacement || replacement === source || replacement.slice(0, replacement.lastIndexOf("/"))
      !== source.slice(0, source.lastIndexOf("/")) || !/\/[a-zA-Z0-9-]+$/.test(replacement)) {
      throw new Error("A distinct replacement browser task is required");
    }
  }
  const saved = siteSessionHandoff(active) ?? await ports.loadDraft?.();
  if (!saved) throw new Error("Saved browser draft is unavailable");
  const bytes = encodeHostedHandoff(saved);
  let draft: HostedHandoffState;
  try {
    draft = decodeHostedHandoff(bytes, { candidateId: session.candidateId,
      runId: input.sourceRunId, job: input.job, employerHost: session.siteHost }, now());
  } finally { bytes.fill(0); }
  if (draft.formUrl !== input.expectedFormUrl || draft.resumeSha256 !== input.resumeSha256) {
    throw new Error("Saved draft belongs to a different application");
  }

  if (active.capturedAt !== draft.capturedAt || !isDeepStrictEqual(active.browserState, draft.browserState)) {
    throw new Error("Saved draft and active browser session do not match");
  }

  const assertActive = async () => {
    await ports.assertPreSubmitRestoreAllowed();
    await ports.registry.requireActive(session.candidateId, session.siteHost,
      session.artifactId, session.revision, Math.floor(now().getTime() / 1000));
  };
  await assertActive();
  const browser = await ports.openFencedBrowser(active.browserState);
  try {
    await assertActive();
    const live = await browser.openForm(draft.formUrl);
    if (!live.authenticated) return "reauthentication-required";
    await restoreApprovedHandoffTextEdits(draft, live.snapshot, {
      assertActive,
      fill: (ref, value) => browser.fillText(ref, value),
    });
    return "restored";
  } finally { await browser.close(); }
}
