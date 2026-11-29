import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DescribeTaskDefinitionCommand, ECSClient } from "@aws-sdk/client-ecs";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialSourceForLead } from "../browser/verify-official.js";
import { requireHostedAccess } from "../hosted/entitlement.js";
import { DynamoCandidatePlanStatus } from "../hosted/aws-plan-status.js";
import { DynamoHostedRunAdmission } from "./aws-enqueue-ports.js";
import { DynamoApplicationDispatchStore } from "./aws-durable-dispatch.js";
import { DurableApplicationJournal, officialJobKey } from "./durable-journal.js";
import { DynamoRealSubmissionPermit, officialLeadReviewFingerprint } from "./real-submission-permit.js";

const REGION = "us-east-1";
const ACCOUNT = "205064803661";
const LEDGER = "openapply-staging-run-ledger";
const LAUNCHER = "openapply-staging-fargate-launcher";
const BROKER = "openapply-staging-artifact-broker";
const uuid = z.uuid().refine(value => value === value.toLowerCase());
const reviewerArn = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);

type Stack = { StackStatus?: string; Parameters?: Array<{ ParameterKey?: string;
  ParameterValue?: string }> };

function stack(name: string): Stack {
  const raw = execFileSync("aws", ["cloudformation", "describe-stacks", "--stack-name", name,
    "--region", REGION, "--output", "json"], { encoding: "utf8", timeout: 30_000 });
  const value = JSON.parse(raw) as { Stacks?: Stack[] };
  const result = value.Stacks?.[0];
  if (!result || !["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(result.StackStatus ?? "")) {
    throw new Error("Reviewed staging stack is unavailable");
  }
  return result;
}

function parameter(value: Stack, name: string): string {
  return value.Parameters?.find(item => item.ParameterKey === name)?.ParameterValue ?? "";
}

export function validatePermitDeployment(launcher: Stack, broker: Stack,
  callerArn: string, taskArn: string): void {
  reviewerArn.parse(callerArn);
  if (parameter(launcher, "EnableReviewedGreenhouseRuns") !== "true"
    || parameter(launcher, "EcsReviewedGreenhouseTaskDefinitionArn") !== taskArn
    || parameter(broker, "EcsReviewedGreenhouseTaskDefinitionArn") !== taskArn) {
    throw new Error("Reviewed Greenhouse task is not enabled and linked in both stacks");
  }
  const launcherOperators = parameter(launcher, "ReviewedOperatorIds").split(",");
  const brokerOperators = parameter(broker, "ReviewedOperatorIds").split(",");
  if (!launcherOperators.includes(callerArn) || !brokerOperators.includes(callerArn)
    || launcherOperators.join(",") !== brokerOperators.join(",")) {
    throw new Error("Current AWS principal is not the configured reviewer");
  }
}

export async function parsePermitArgs(args: string[]) {
  const commit = args.includes("--commit");
  const options = args.filter(arg => arg !== "--commit");
  if (options.length !== 2 || options[0] !== "--input-file"
    || !options[1] || !isAbsolute(options[1])
    || args.filter(arg => arg === "--commit").length > 1) {
    throw new Error("Usage: issue-real-submission-permit-cli --input-file /absolute/private/review.json [--commit]");
  }
  const path = options[1];
  const info = await lstat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096
    || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("Permit review file must be private, regular, and at most 4 KB");
  }
  const values = z.strictObject({ candidateId: uuid, runId: uuid,
    reviewedPostingUrl: z.url(), reviewedConsentVersion: z.number().int().positive(),
    reviewedTaskArn: z.string().regex(
      /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/),
  }).parse(JSON.parse(await readFile(path, "utf8")));
  return { ...values, consentVersion: values.reviewedConsentVersion, commit };
}

export async function issueReviewedStagingPermit(args: string[]): Promise<"dry-run" | "issued"> {
  const input = await parsePermitArgs(args);
  const sts = new STSClient({ region: REGION });
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  if (identity.Account !== ACCOUNT || !identity.Arn) throw new Error("AWS account mismatch");
  const launcher = stack(LAUNCHER);
  const broker = stack(BROKER);
  validatePermitDeployment(launcher, broker, identity.Arn, input.reviewedTaskArn);
  const ecs = new ECSClient({ region: REGION });
  const task = (await ecs.send(new DescribeTaskDefinitionCommand({
    taskDefinition: input.reviewedTaskArn }))).taskDefinition;
  const browser = task?.containerDefinitions?.find(item => item.name === "browser-worker");
  const env = new Map(browser?.environment?.map(item => [item.name, item.value]) ?? []);
  if (task?.taskDefinitionArn !== input.reviewedTaskArn
    || task.taskRoleArn !== parameter(launcher, "EcsReviewedGreenhouseTaskRoleArn")
    || task.executionRoleArn !== parameter(launcher, "EcsReviewedGreenhouseExecutionRoleArn")
    || !/^205064803661\.dkr\.ecr\.us-east-1\.amazonaws\.com\/openapply-staging-browser@sha256:[a-f0-9]{64}$/.test(browser?.image ?? "")
    || env.get("OPENAPPLY_CLOUD_TASK_MODE") !== "greenhouse"
    || env.get("OPENAPPLY_CLOUD_GREENHOUSE_ENABLED") !== "1"
    || env.get("OPENAPPLY_SUBMISSION_MODE") !== "disabled") {
    throw new Error("Reviewed task revision fails immutable safe-mode checks");
  }
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
  const admission = new DynamoHostedRunAdmission(db, LEDGER);
  const run = await admission.loadPreviewRun(input.candidateId, input.runId);
  if (run.job.provider.toLowerCase() !== "greenhouse"
    || input.consentVersion !== (await admission.loadIdentity(input.candidateId, input.runId)).consentVersion
    || !await admission.hasCurrentConsent(input.candidateId, input.runId)) {
    throw new Error("Run is not eligible for reviewed submission");
  }
  const dispatch = await new DynamoApplicationDispatchStore(db, LEDGER)
    .read(input.candidateId, input.runId);
  if (dispatch?.state !== "queued") throw new Error("Run is not queued for a first launch");
  const now = Math.floor(Date.now() / 1000);
  const lead = (await db.send(new GetCommand({ TableName: LEDGER,
    Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" }, ConsistentRead: true }))).Item;
  const official = typeof lead?.canonicalUrl === "string"
    ? officialSourceForLead(lead.canonicalUrl) : null;
  if (!official || official.source.provider !== "greenhouse"
    || official.source.company.toLowerCase() !== run.job.employerId.toLowerCase()
    || official.postingId.toLowerCase() !== run.job.requisitionId.toLowerCase()
    || lead?.jobKey !== officialJobKey(run.job) || lead?.status !== "open"
    || lead.embeddedApplicationUrl !== undefined
    || !Number.isSafeInteger(lead?.expiresAt) || lead.expiresAt <= now
    || !Number.isSafeInteger(lead?.verifiedAtEpoch)
    || lead.canonicalUrl !== input.reviewedPostingUrl) {
    throw new Error("Reviewed posting does not match the verified exact job");
  }
  const submitted = await new DurableApplicationJournal(db, LEDGER)
    .readSubmission(input.candidateId, run.job);
  if (submitted.status !== "not_started") throw new Error("Submission intent already exists");
  const entitlements = await new DynamoCandidatePlanStatus(db, "openapply-staging-entitlements")
    .loadEntitlements(run.subjectId);
  requireHostedAccess(run.subjectId, entitlements);
  if (!input.commit) return "dry-run";
  await new DynamoRealSubmissionPermit(db, LEDGER,
    parameter(launcher, "ReviewedOperatorIds").split(","))
    .issue({ candidateId: input.candidateId, runId: input.runId, job: run.job,
      leadId: run.leadId, reviewedPostingUrl: input.reviewedPostingUrl,
      reviewedVerifiedAtEpoch: lead.verifiedAtEpoch,
      reviewedLeadFingerprint: officialLeadReviewFingerprint(lead),
      consentVersion: input.consentVersion, reviewedTaskArn: input.reviewedTaskArn,
      approvedBy: identity.Arn, nowEpoch: now, lifetimeSeconds: 600 });
  return "issued";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  issueReviewedStagingPermit(process.argv.slice(2)).then(result => {
    process.stdout.write(result === "issued"
      ? "One-run staging permit issued for 10 minutes.\n"
      : "Staging permit preflight passed; no permit was written. Add --commit after operator review.\n");
  }).catch(error => {
    process.stderr.write(`Staging permit unavailable: ${error instanceof Error ? error.message : "unknown"}\n`);
    process.exitCode = 1;
  });
}
