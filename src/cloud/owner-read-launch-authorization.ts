import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "./durable-journal.js";
import { DynamoHostedRunAdmission } from "./aws-enqueue-ports.js";
import { DynamoApplicationDispatchStore } from "./aws-durable-dispatch.js";
import { DynamoRealSubmissionPermit } from "./real-submission-permit.js";
import { DynamoCandidatePlanStatus } from "../hosted/aws-plan-status.js";
import { requireHostedAccess } from "../hosted/entitlement.js";
import type { OwnerReadLaunchConfig, OwnerReadLaunchScope } from "./owner-read-launcher.js";

/** All records are trusted ledger reads. The launch transaction repeats the
 * mutable run/consent/lease/permit checks, and the private read Lambda checks
 * them again before and after fetching. */
export class DynamoOwnerReadLaunchAuthorization {
  private readonly admission: DynamoHostedRunAdmission;
  private readonly dispatch: DynamoApplicationDispatchStore;
  private readonly permit: DynamoRealSubmissionPermit;
  private readonly billing: DynamoCandidatePlanStatus;

  constructor(db: DynamoDBDocumentClient, private readonly config: OwnerReadLaunchConfig,
    entitlementTable: string, reviewerIds: readonly string[]) {
    if (config.ledgerTable !== "openapply-staging-run-ledger"
      || !entitlementTable || entitlementTable === config.ledgerTable) {
      throw new Error("Owner read authorization unavailable");
    }
    this.admission = new DynamoHostedRunAdmission(db, config.ledgerTable);
    this.dispatch = new DynamoApplicationDispatchStore(db, config.ledgerTable);
    this.permit = new DynamoRealSubmissionPermit(db, config.ledgerTable, reviewerIds);
    this.billing = new DynamoCandidatePlanStatus(db, entitlementTable);
  }

  async allows(scope: OwnerReadLaunchScope,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<boolean> {
    try {
      if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 0) return false;
      const identity = await this.admission.loadIdentity(scope.candidateId, scope.runId);
      if (identity.consentVersion !== scope.consentVersion
        || officialJobKey(identity.job) !== scope.jobKey
        || !await (this.config.containerName === "owner-material"
          ? this.admission.hasArtifactGrantEligibility(scope.candidateId,
            scope.runId, scope.leaseToken, nowEpoch)
          : this.admission.hasHandoffUploadEligibility(scope.candidateId,
            scope.runId, scope.leaseToken, nowEpoch))) return false;
      const dispatch = await this.dispatch.read(scope.candidateId, scope.runId);
      if (dispatch?.state !== "launched") return false;
      if (!await this.permit.allows(scope.candidateId, scope.runId,
        identity.job, scope.consentVersion, this.config.browserTaskDefinitionArn, nowEpoch)) {
        return false;
      }
      const paid = await this.billing.loadStablePaidRows(identity.subjectId);
      if (!paid) return false;
      const access = requireHostedAccess(identity.subjectId,
        paid.rows.filter(row => row.record.kind !== "free-grant").map(row => row.record),
        new Date(nowEpoch * 1000));
      return access.kind !== "free-grant";
    } catch { return false; }
  }
}
