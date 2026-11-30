import { ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { AwsSiteBrowserFixtureDrafts } from "./aws-site-browser-fixture-drafts.js";
import { AwsSiteBrowserTasks } from "./aws-site-browser-tasks.js";
import { DynamoSiteConnectIntents } from "./aws-site-connect-intent.js";
import { registerSiteBrowserTask } from "./site-browser-bootstrap.js";
import { DynamoOnboardingMarkers } from "../hosted/aws-onboarding-store.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Private site-browser registration configuration is incomplete");
  return value;
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ecs = new ECSClient({});

export async function handler(event: Parameters<typeof registerSiteBrowserTask>[0]) {
  if (process.env.SITE_BROWSER_FIXTURE_ONLY !== "true") {
    return { statusCode: 404, headers: { "cache-control": "no-store" }, body: "" };
  }
  const clusterArn = required("SITE_BROWSER_CLUSTER_ARN");
  const tasks = new AwsSiteBrowserTasks(ecs, { clusterArn,
    taskDefinitionArn: required("SITE_BROWSER_TASK_DEFINITION"), privateSubnet: required("SITE_BROWSER_SUBNET"),
    securityGroup: required("SITE_BROWSER_SECURITY_GROUP"),
  });
  const ledger = required("RUN_LEDGER_TABLE");
  const deletions = new DynamoOnboardingMarkers(db, ledger);
  const table = required("SITE_BROWSER_TABLE");
  const intents = new DynamoSiteConnectIntents(db, table, ledger);
  const drafts = new AwsSiteBrowserFixtureDrafts(db, table, ledger);
  return registerSiteBrowserTask(event, { clusterArn, taskRoleArn: required("SITE_BROWSER_ROLE_ARN"),
    privateVpceId: required("SITE_BROWSER_VPCE_ID") }, {
    intents: {
      async read(candidateId, handoffId) {
        const intent = await intents.read(candidateId, handoffId);
        return intent?.siteHost === "site-browser-fixture.example.test" ? intent : null;
      },
      bindOwnerTask: intents.bindOwnerTask.bind(intents),
      bindOwnerRelayCertificate: intents.bindOwnerRelayCertificate.bind(intents),
    },
    tasks, async restoreFixtureDraft(candidateId, handoffId, now) {
      return (await drafts.read(candidateId, handoffId, now))?.value;
    }, async assertCandidateActive(candidateId) {
      if (await deletions.isDeleted(candidateId)) throw new Error("Candidate is unavailable");
    },
  });
}
