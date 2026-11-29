import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertOwnerWatchdogHealth } from "./aws-owner-watchdog-health-preflight.mjs";

const account = "205064803661";
const region = "us-east-1";
const topicArn = `arn:aws:sns:${region}:${account}:openapply-owner-alerts`;
const alertEmail = "owner@example.com";
const functionName = "openapply-staging-synthetic-owner-stop";
const functionArn = `arn:aws:lambda:${region}:${account}:function:${functionName}`;
const ruleName = "openapply-staging-synthetic-owner-stop-rule";
const ruleArn = `arn:aws:events:${region}:${account}:rule/${ruleName}`;
const clusterArn = `arn:aws:ecs:${region}:${account}:cluster/openapply-staging-synthetic-owner`;
const taskDefinitionArn =
  `arn:aws:ecs:${region}:${account}:task-definition/openapply-staging-synthetic-owner-runtime:3`;
const names = {
  MissedInvocationsAlarmName: "missed-owner-watchdog",
  ErrorsAlarmName: "owner-watchdog-errors",
  ThrottlesAlarmName: "owner-watchdog-throttles",
  DeliveryFailuresAlarmName: "owner-watchdog-delivery",
};
function fixture() {
  const nowEpoch = 1_800_000_000;
  const outputs = {
    OwnerClusterArn: clusterArn, WatchdogArn: functionArn, ScheduleState: "ENABLED",
    HealthAlarmTopicArn: topicArn, ...names,
  };
  const resources = [
    ["OwnerStopFunction", "AWS::Lambda::Function", functionName],
    ["OwnerStopRule", "AWS::Events::Rule", ruleName],
    ["OwnerStopPermission", "AWS::Lambda::Permission", "owner-stop-permission"],
    ["WatchdogMissedInvocationsAlarm", "AWS::CloudWatch::Alarm", names.MissedInvocationsAlarmName],
    ["WatchdogErrorsAlarm", "AWS::CloudWatch::Alarm", names.ErrorsAlarmName],
    ["WatchdogThrottlesAlarm", "AWS::CloudWatch::Alarm", names.ThrottlesAlarmName],
    ["WatchdogDeliveryFailuresAlarm", "AWS::CloudWatch::Alarm", names.DeliveryFailuresAlarmName],
    ["HealthAlertTopic", "AWS::SNS::Topic", topicArn],
    ["HealthAlertTopicPolicy", "AWS::SNS::TopicPolicy", "topic-policy-owned"],
    ["HealthAlertSubscription", "AWS::SNS::Subscription", "subscription-owned"],
  ].map(([LogicalResourceId, ResourceType, PhysicalResourceId]) =>
    ({ LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus: "UPDATE_COMPLETE" }));
  const alarm = (name, namespace, metric, dimension, value, comparison, threshold,
    periods, missing) => ({
    AlarmName: name, AlarmArn: `arn:aws:cloudwatch:${region}:${account}:alarm:${name}`,
    Namespace: namespace, MetricName: metric,
    Dimensions: [{ Name: dimension, Value: value }], Statistic: "Sum", Period: 60,
    EvaluationPeriods: periods, DatapointsToAlarm: periods, Threshold: threshold,
    ComparisonOperator: comparison, TreatMissingData: missing,
    ActionsEnabled: true, AlarmActions: [topicArn], OKActions: [topicArn], StateValue: "OK",
  });
  return {
    accountId: account, region, nowEpoch,
    stack: {
      StackStatus: "UPDATE_COMPLETE",
      Parameters: [
        ["EnableSyntheticOwnerStopWatchdog", "true"], ["EnableSchedule", "true"],
        ["EnableWatchdogHealthAlarms", "true"], ["AlertEmail", alertEmail],
        ["OwnerTaskDefinitionArn", taskDefinitionArn],
      ].map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
      Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
    },
    resources: { StackResources: resources },
    topic: { Attributes: { Owner: account, SubscriptionsConfirmed: "1",
      Policy: JSON.stringify({ Statement: [{ Sid: "ExactWatchdogAlarmsPublish", Effect: "Allow",
        Principal: { Service: "cloudwatch.amazonaws.com" }, Action: "sns:Publish",
        Resource: topicArn, Condition: { StringEquals: { "aws:SourceAccount": account },
          ArnEquals: { "aws:SourceArn": Object.values(names).map(name =>
            `arn:aws:cloudwatch:${region}:${account}:alarm:${name}`) } } }] }) } },
    subscriptions: { Subscriptions: [{ TopicArn: topicArn,
      Protocol: "email", Endpoint: alertEmail,
      SubscriptionArn: `arn:aws:sns:${region}:${account}:openapply-owner-alerts:confirmed` }] },
    subscriptionAttributes: { Attributes: { PendingConfirmation: "false",
      TopicArn: topicArn, Protocol: "email", Endpoint: alertEmail } },
    rule: { Name: ruleName, Arn: ruleArn, State: "ENABLED", ScheduleExpression: "rate(1 minute)" },
    targets: { Targets: [{ Id: "SyntheticOwnerStop", Arn: functionArn }] },
    lambdaPolicy: { Policy: JSON.stringify({ Statement: [{ Sid: "owner-stop-permission",
      Effect: "Allow", Principal: { Service: "events.amazonaws.com" },
      Action: "lambda:InvokeFunction", Resource: functionArn,
      Condition: { StringLike: { "AWS:SourceArn": ruleArn } } }] }) },
    lambda: { FunctionName: functionName, FunctionArn: functionArn,
      State: "Active", LastUpdateStatus: "Successful", Environment: { Variables: {
        OWNER_CLUSTER_ARN: clusterArn, OWNER_TASK_DEFINITION_ARN: taskDefinitionArn,
        ENABLE_SYNTHETIC_OWNER_WATCHDOG: "true",
      } } },
    alarms: [
      alarm(names.MissedInvocationsAlarmName, "AWS/Lambda", "Invocations",
        "FunctionName", functionName, "LessThanThreshold", 1, 3, "breaching"),
      alarm(names.ErrorsAlarmName, "AWS/Lambda", "Errors",
        "FunctionName", functionName, "GreaterThanThreshold", 0, 1, "notBreaching"),
      alarm(names.ThrottlesAlarmName, "AWS/Lambda", "Throttles",
        "FunctionName", functionName, "GreaterThanThreshold", 0, 1, "notBreaching"),
      alarm(names.DeliveryFailuresAlarmName, "AWS/Events", "FailedInvocations",
        "RuleName", ruleName, "GreaterThanThreshold", 0, 1, "notBreaching"),
    ],
    invocationMetrics: { Datapoints: [{ Sum: 1,
      Timestamp: new Date((nowEpoch - 60) * 1000).toISOString() }] },
  };
}

test("accepts only a healthy owned schedule with a confirmed notification path", () => {
  assert.deepEqual(assertOwnerWatchdogHealth(fixture()), { clusterArn, taskDefinitionArn });
});
test("fails closed on a missed schedule, stale metric, or disabled alarm actions", () => {
  for (const mutate of [
    s => { s.rule.State = "DISABLED"; },
    s => { s.invocationMetrics.Datapoints = []; },
    s => { s.invocationMetrics.Datapoints[0].Timestamp =
      new Date((s.nowEpoch - 400) * 1000).toISOString(); },
    s => { s.alarms[0].StateValue = "ALARM"; },
    s => { s.alarms[0].ActionsEnabled = false; },
  ]) {
    const snapshot = fixture(); mutate(snapshot);
    assert.throws(() => assertOwnerWatchdogHealth(snapshot), /Owner watchdog health preflight/);
  }
});
test("rejects removed, replaced, extra, or paginated EventBridge targets", () => {
  for (const mutate of [
    s => { s.targets.Targets = []; },
    s => { s.targets.Targets[0].Id = "UnreviewedTarget"; },
    s => { s.targets.Targets[0].Arn = `${functionArn}-different`; },
    s => { s.targets.Targets.push({ Id: "Extra", Arn: functionArn }); },
    s => { s.targets.NextToken = "more"; },
    s => { s.targets.Targets[0].Input = "{}"; },
  ]) {
    const snapshot = fixture(); mutate(snapshot);
    assert.throws(() => assertOwnerWatchdogHealth(snapshot), /scheduled rule does not invoke/);
  }
});
test("rejects missing or mis-scoped Lambda invoke permission", () => {
  for (const mutate of [
    s => { s.lambdaPolicy = undefined; },
    s => { s.lambdaPolicy.Policy = JSON.stringify({ Statement: [] }); },
    s => { s.resources.StackResources = s.resources.StackResources.filter(row =>
      row.LogicalResourceId !== "OwnerStopPermission"); },
    s => { const p = JSON.parse(s.lambdaPolicy.Policy); p.Statement[0].Principal.Service = "sns.amazonaws.com";
      s.lambdaPolicy.Policy = JSON.stringify(p); },
    s => { const p = JSON.parse(s.lambdaPolicy.Policy);
      p.Statement[0].Condition.StringLike["AWS:SourceArn"] = `${ruleArn}-other`;
      s.lambdaPolicy.Policy = JSON.stringify(p); },
    s => { const p = JSON.parse(s.lambdaPolicy.Policy);
      p.Statement[0].Condition.StringLike["AWS:SourceArn"] = `${ruleArn}*`;
      s.lambdaPolicy.Policy = JSON.stringify(p); },
    s => { const p = JSON.parse(s.lambdaPolicy.Policy);
      p.Statement[0].Condition.StringLike["AWS:SourceAccount"] = account;
      s.lambdaPolicy.Policy = JSON.stringify(p); },
  ]) {
    const snapshot = fixture(); mutate(snapshot);
    assert.throws(() => assertOwnerWatchdogHealth(snapshot), /Owner watchdog health preflight/);
  }
});
test("rejects changed metric dimensions and missing or unconfirmed subscribers", () => {
  for (const mutate of [
    s => { s.alarms[3].Dimensions[0].Value = "different-rule"; },
    s => { s.alarms[0].TreatMissingData = "notBreaching"; },
    s => { s.alarms[1].AlarmActions = []; },
    s => { s.topic.Attributes.SubscriptionsConfirmed = "0"; },
    s => { s.subscriptions.Subscriptions[0].SubscriptionArn = "PendingConfirmation"; },
    s => { s.subscriptionAttributes.Attributes.FilterPolicy = "{}"; },
    s => { s.topic.Attributes.Policy = "{}"; },
    s => { const p = JSON.parse(s.topic.Attributes.Policy); p.Statement.push({
      Effect: "Allow", Principal: "*", Action: "sns:Publish", Resource: topicArn });
      s.topic.Attributes.Policy = JSON.stringify(p); },
    s => { s.stack.Outputs.find(row => row.OutputKey === "HealthAlarmTopicArn").OutputValue =
      `arn:aws:sns:us-west-2:${account}:wrong`; },
  ]) {
    const snapshot = fixture(); mutate(snapshot);
    assert.throws(() => assertOwnerWatchdogHealth(snapshot), /Owner watchdog health preflight/);
  }
});
test("health alarms stay disabled by default and require an enabled schedule", () => {
  const template = readFileSync(new URL("../deploy/aws/synthetic-owner-stop-watchdog-staging.yaml",
    import.meta.url), "utf8");
  assert.match(template, /EnableWatchdogHealthAlarms:\n\s+Type: String\n\s+Default: 'false'/);
  assert.match(template, /HealthAlarmConfiguration:[\s\S]*?EnableSchedule, 'true'/);
  assert.match(template, /WatchdogMissedInvocationsAlarm:[\s\S]*?TreatMissingData: breaching/);
  assert.match(template, /WatchdogDeliveryFailuresAlarm:[\s\S]*?MetricName: FailedInvocations/);
});
