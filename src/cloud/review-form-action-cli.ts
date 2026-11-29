import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DescribeTaskDefinitionCommand, ECSClient } from "@aws-sdk/client-ecs";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { validatePermitDeployment } from "./issue-real-submission-permit-cli.js";
import { DynamoReviewedFormAction } from "./reviewed-form-action.js";

const REGION = "us-east-1";
const ACCOUNT = "205064803661";
const LEDGER = "openapply-staging-run-ledger";
const LAUNCHER = "openapply-staging-fargate-launcher";
const BROKER = "openapply-staging-artifact-broker";
const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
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

export async function parseReviewActionArgs(args: string[]) {
  const commit = args.includes("--commit");
  const options = args.filter(arg => arg !== "--commit");
  if (options.length !== 2 || options[0] !== "--input-file" || !options[1]
    || !isAbsolute(options[1]) || args.filter(arg => arg === "--commit").length > 1) {
    throw new Error("Usage: review-form-action-cli --input-file /absolute/private/review.json [--commit]");
  }
  const info = await lstat(options[1]);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096
    || (process.getuid && info.uid !== process.getuid())) {
    throw new Error("Form-action review file must be private, regular, and at most 4 KB");
  }
  const values = z.strictObject({ candidateId: uuid, runId: uuid, leaseToken: uuid,
    reviewedPostUrl: z.url(), reviewedTaskArn: taskArn }).parse(
    JSON.parse(await readFile(options[1], "utf8")));
  return { ...values, commit };
}

export async function reviewStagingFormAction(args: string[]): Promise<"dry-run" | "issued"> {
  const input = await parseReviewActionArgs(args);
  const identity = await new STSClient({ region: REGION }).send(new GetCallerIdentityCommand({}));
  if (identity.Account !== ACCOUNT || !identity.Arn) throw new Error("AWS account mismatch");
  const launcher = stack(LAUNCHER);
  const broker = stack(BROKER);
  validatePermitDeployment(launcher, broker, identity.Arn, input.reviewedTaskArn);
  const task = (await new ECSClient({ region: REGION }).send(new DescribeTaskDefinitionCommand({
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
  return new DynamoReviewedFormAction(db, LEDGER,
    parameter(launcher, "ReviewedOperatorIds").split(","))
    .review({ candidateId: input.candidateId, runId: input.runId,
      leaseToken: input.leaseToken, postUrl: input.reviewedPostUrl,
      reviewedTaskArn: input.reviewedTaskArn, approvedBy: identity.Arn }, input.commit);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  reviewStagingFormAction(process.argv.slice(2)).then(result => {
    process.stdout.write(result === "issued"
      ? "One-run form action recorded for a short staging window.\n"
      : "Form-action preflight passed; no row was written. Add --commit after operator review.\n");
  }).catch(error => {
    process.stderr.write(`Form-action review unavailable: ${error instanceof Error ? error.message : "unknown"}\n`);
    process.exitCode = 1;
  });
}
