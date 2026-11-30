import { isDeepStrictEqual } from "node:util";
import type { BrowserSnapshot } from "../browser/actions.js";
import type { OfficialJobIdentity } from "./durable-journal.js";
import { restoreApprovedHandoffTextEdits } from "./handoff-text-edits.js";
import { decodeHostedHandoff, encodeHostedHandoff, type HostedHandoffState } from "./hosted-handoff-state.js";
import { loadHostedSiteSession, type SiteSessionBinding } from "./hosted-site-session-lifecycle.js";
import { siteSessionHandoff, type HostedSiteSession } from "./hosted-site-session.js";
import type { AwsSiteBrowserTasks } from "./aws-site-browser-tasks.js";
import type { SiteBrowserRelayScope } from "../hosted/site-browser-relay-http.js";

type SiteSessionPorts = Parameters<typeof loadHostedSiteSession>[1];
type AuthorizedRestoreBrowser = {
  /** The provider adapter checks its signed-in indicator on the exact form. */
  openForm(url: string): Promise<{ authenticated: boolean; snapshot: BrowserSnapshot }>;
  fillText(ref: string, value: string): Promise<BrowserSnapshot>;
  close(): Promise<void>;
};
export interface HostedDraftRestoreBinding {
  session: SiteSessionBinding;
  sourceRunId: string;
  job: OfficialJobIdentity;
  expectedFormUrl: string;
  resumeSha256: string;
}

/** Pre-submit recovery. The task must already be in its private network with
 * a reviewed provider-specific egress fence. No browser or credential state
 * is created unless the original application and active site session match. */
export async function authorizeHostedDraftRestore(input: HostedDraftRestoreBinding, ports: SiteSessionPorts & {
  loadDraft?(): Promise<HostedHandoffState>;
  /** The private bootstrap derives this scope from IAM and the current intent. */
  replacement?: { scope: SiteBrowserRelayScope; sourceHandoffId?: string;
    tasks: Pick<AwsSiteBrowserTasks, "requireStoppedReplacement"> };
  /** Must check the current task lease, approved source/replacement linkage,
   * current job identity, account status and absence of final submit intent. */
  assertPreSubmitRestoreAllowed(): Promise<void>;
  clock?: () => Date;
}) {
  const now = ports.clock ?? (() => new Date());
  await ports.assertPreSubmitRestoreAllowed();
  const { session } = input;
  const active = await loadHostedSiteSession(session, ports, now);
  const assertTaskPair = async () => {
    if (!active.draft) return;
    const replacement = ports.replacement;
    if (!replacement || replacement.scope.candidateId !== session.candidateId
      || replacement.scope.siteHost !== session.siteHost
      || (replacement.sourceHandoffId !== undefined && replacement.sourceHandoffId !== active.draft.sourceHandoffId)) {
      throw new Error("A distinct replacement browser task is required");
    }
    await replacement.tasks.requireStoppedReplacement({ candidateId: session.candidateId,
      siteHost: session.siteHost, handoffId: active.draft.sourceHandoffId,
      ownerTaskArn: active.draft.sourceTaskArn }, replacement.scope);
  };
  await assertTaskPair();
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
    await assertTaskPair();
    await ports.registry.requireActive(session.candidateId, session.siteHost,
      session.artifactId, session.revision, Math.floor(now().getTime() / 1000));
  };
  await assertActive();
  return { draft, assertActive };
}

export async function restoreAuthorizedHostedDraft(input: HostedDraftRestoreBinding,
  ports: Parameters<typeof authorizeHostedDraftRestore>[1] & {
    openFencedBrowser(browserState: HostedSiteSession["browserState"]): Promise<AuthorizedRestoreBrowser>;
  }): Promise<"restored" | "reauthentication-required"> {
  const { draft, assertActive } = await authorizeHostedDraftRestore(input, ports);
  return replayAuthorizedHostedDraft(draft, { assertActive, openFencedBrowser: ports.openFencedBrowser });
}

/** The replacement calls the private authorization endpoint before opening
 * Chromium and again before each edit. No submission action is exposed. */
export async function replayAuthorizedHostedDraft(draft: HostedHandoffState, ports: {
  assertActive(): Promise<void>;
  openFencedBrowser(browserState: HostedSiteSession["browserState"]): Promise<AuthorizedRestoreBrowser>;
}): Promise<"restored" | "reauthentication-required"> {
  const { assertActive } = ports;
  await assertActive();
  const browser = await ports.openFencedBrowser(draft.browserState);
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
