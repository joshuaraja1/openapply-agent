import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const alarmSpecs = {
  MissedInvocationsAlarmName: {
    logicalId: "WatchdogMissedInvocationsAlarm", namespace: "AWS/Lambda",
    metric: "Invocations", dimension: "FunctionName", comparison: "LessThanThreshold",
    threshold: 1, periods: 3, datapoints: 3, missing: "breaching",
  },
  ErrorsAlarmName: {
    logicalId: "WatchdogErrorsAlarm", namespace: "AWS/Lambda",
    metric: "Errors", dimension: "FunctionName", comparison: "GreaterThanThreshold",
    threshold: 0, periods: 1, datapoints: 1, missing: "notBreaching",
  },
  ThrottlesAlarmName: {
    logicalId: "WatchdogThrottlesAlarm", namespace: "AWS/Lambda",
    metric: "Throttles", dimension: "FunctionName", comparison: "GreaterThanThreshold",
    threshold: 0, periods: 1, datapoints: 1, missing: "notBreaching",
  },
  DeliveryFailuresAlarmName: {
    logicalId: "WatchdogDeliveryFailuresAlarm", namespace: "AWS/Events",
    metric: "FailedInvocations", dimension: "RuleName", comparison: "GreaterThanThreshold",
    threshold: 0, periods: 1, datapoints: 1, missing: "notBreaching",
  },
};

function assert(ok, message) {
  if (!ok) throw new Error(`Owner watchdog health preflight: ${message}`);
}
function outputsOf(stack) {
  return Object.fromEntries((stack?.Outputs ?? []).map(({ OutputKey, OutputValue }) =>
    [OutputKey, OutputValue]));
}
function paramsOf(stack) {
  return Object.fromEntries((stack?.Parameters ?? []).map(({ ParameterKey, ParameterValue }) =>
    [ParameterKey, ParameterValue]));
}

/** A launch gate for the current synthetic owner task revision, not a runtime guarantee. */
export function assertOwnerWatchdogHealth(snapshot) {
  const { stack, resources, alarms, topic, subscriptions, subscriptionAttributes, rule, targets, lambda, lambdaPolicy, invocationMetrics,
    region, accountId, nowEpoch } = snapshot;
  assert(["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(stack?.StackStatus),
    "watchdog stack is not complete");
  const out = outputsOf(stack);
  const params = paramsOf(stack);
  assert(params.EnableSyntheticOwnerStopWatchdog === "true"
    && params.EnableSchedule === "true"
    && params.EnableWatchdogHealthAlarms === "true"
    && out.ScheduleState === "ENABLED",
  "watchdog, schedule, or health alarms are disabled");
  const topicArn = out.HealthAlarmTopicArn;
  const confirmed = subscriptions?.Subscriptions?.filter(sub =>
    sub.TopicArn === topicArn && sub.Protocol === "email"
    && sub.Endpoint === params.AlertEmail
    && sub.SubscriptionArn?.startsWith(`arn:aws:sns:${region}:${accountId}:`)) ?? [];
  assert(params.AlertEmail && topicArn?.startsWith(`arn:aws:sns:${region}:${accountId}:`)
    && topic?.Attributes?.Owner === accountId
    && Number(topic.Attributes.SubscriptionsConfirmed) >= 1
    && !subscriptions?.NextToken
    && confirmed.length === 1
    && subscriptionAttributes?.Attributes?.PendingConfirmation === "false"
    && subscriptionAttributes.Attributes.TopicArn === topicArn
    && subscriptionAttributes.Attributes.Endpoint === params.AlertEmail
    && subscriptionAttributes.Attributes.Protocol === "email"
    && !subscriptionAttributes.Attributes.FilterPolicy,
  "alert topic lacks a confirmed, unfiltered email subscription");
  const rows = resources?.StackResources ?? [];
  const owned = (logicalId, type, physicalId) =>
    rows.some(row => row.LogicalResourceId === logicalId && row.ResourceType === type
      && row.PhysicalResourceId === physicalId
      && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus));
  assert(owned("OwnerStopFunction", "AWS::Lambda::Function", lambda?.FunctionName)
    && owned("OwnerStopRule", "AWS::Events::Rule", rule?.Name)
    && rows.some(row => row.LogicalResourceId === "OwnerStopPermission"
      && row.ResourceType === "AWS::Lambda::Permission"
      && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus))
    && owned("HealthAlertTopic", "AWS::SNS::Topic", topicArn)
    && rows.some(row => row.LogicalResourceId === "HealthAlertTopicPolicy"
      && row.ResourceType === "AWS::SNS::TopicPolicy"
      && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus))
    && rows.some(row => row.LogicalResourceId === "HealthAlertSubscription"
      && row.ResourceType === "AWS::SNS::Subscription"
      && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus))
    && out.WatchdogArn === lambda?.FunctionArn
    && out.OwnerClusterArn === lambda?.Environment?.Variables?.OWNER_CLUSTER_ARN
    && params.OwnerTaskDefinitionArn === lambda?.Environment?.Variables?.OWNER_TASK_DEFINITION_ARN
    && lambda?.Environment?.Variables?.ENABLE_SYNTHETIC_OWNER_WATCHDOG === "true"
    && lambda?.State === "Active" && lambda?.LastUpdateStatus === "Successful"
    && rule?.State === "ENABLED" && rule?.ScheduleExpression === "rate(1 minute)",
  "watchdog function or scheduled rule differs from the owned stack");
  assert(targets && !targets.NextToken && targets.Targets?.length === 1
    && targets.Targets[0].Id === "SyntheticOwnerStop"
    && targets.Targets[0].Arn === lambda.FunctionArn
    && Object.keys(targets.Targets[0]).length === 2,
  "scheduled rule does not invoke only the owned watchdog Lambda");
  let invokePolicy;
  try { invokePolicy = JSON.parse(lambdaPolicy?.Policy); } catch { /* fail closed below */ }
  const invoke = invokePolicy?.Statement?.find(statement =>
    statement.Effect === "Allow"
    && statement.Principal?.Service === "events.amazonaws.com"
    && statement.Action === "lambda:InvokeFunction"
    && statement.Resource === lambda.FunctionArn
    && (statement.Condition?.StringLike?.["AWS:SourceArn"] === rule.Arn
      || statement.Condition?.ArnLike?.["AWS:SourceArn"] === rule.Arn));
  assert(invoke && invokePolicy.Statement.length === 1
    && Object.keys(invoke.Condition).length === 1
    && Object.keys(invoke.Condition.StringLike ?? invoke.Condition.ArnLike).length === 1,
  "owned EventBridge rule lacks exact Lambda invoke permission");
  assert(Array.isArray(alarms) && alarms.length === Object.keys(alarmSpecs).length,
    "expected four owned metric alarms");
  const alarmArns = Object.keys(alarmSpecs).map(key =>
    `arn:aws:cloudwatch:${region}:${accountId}:alarm:${out[key]}`);
  let policy;
  try { policy = JSON.parse(topic.Attributes.Policy); } catch { /* fail closed below */ }
  assert(policy?.Statement?.length === 1
    && policy.Statement[0].Effect === "Allow"
    && policy.Statement[0].Sid === "ExactWatchdogAlarmsPublish"
    && policy.Statement[0].Principal?.Service === "cloudwatch.amazonaws.com"
    && ["sns:Publish", "SNS:Publish"].includes(policy.Statement[0].Action)
    && policy.Statement[0].Resource === topicArn
    && policy.Statement[0].Condition?.StringEquals?.["aws:SourceAccount"] === accountId
    && JSON.stringify(policy.Statement[0].Condition?.ArnEquals?.["aws:SourceArn"])
      === JSON.stringify(alarmArns),
  "alert topic does not permit only the exact watchdog alarms to publish");
  for (const [output, spec] of Object.entries(alarmSpecs)) {
    const name = out[output];
    const alarm = alarms.find(row => row.AlarmName === name);
    const dimensionValue = spec.dimension === "FunctionName" ? lambda.FunctionName : rule.Name;
    assert(name && owned(spec.logicalId, "AWS::CloudWatch::Alarm", name)
      && alarm?.Namespace === spec.namespace && alarm.MetricName === spec.metric
      && JSON.stringify(alarm.Dimensions) === JSON.stringify([
        { Name: spec.dimension, Value: dimensionValue },
      ])
      && alarm.Statistic === "Sum" && alarm.Period === 60
      && alarm.EvaluationPeriods === spec.periods
      && (alarm.DatapointsToAlarm ?? alarm.EvaluationPeriods) === spec.datapoints
      && alarm.Threshold === spec.threshold
      && alarm.ComparisonOperator === spec.comparison
      && alarm.TreatMissingData === spec.missing
      && alarm.ActionsEnabled === true
      && alarm.AlarmArn === `arn:aws:cloudwatch:${region}:${accountId}:alarm:${name}`
      && JSON.stringify(alarm.AlarmActions) === JSON.stringify([topicArn])
      && JSON.stringify(alarm.OKActions) === JSON.stringify([topicArn])
      && alarm.StateValue === "OK",
    `alarm ${spec.logicalId} is not ready or cannot notify`);
  }
  assert(Number.isSafeInteger(nowEpoch)
    && invocationMetrics?.Datapoints?.some(point =>
      Number(point.Sum) >= 1
      && Date.parse(point.Timestamp) >= (nowEpoch - 300) * 1000
      && Date.parse(point.Timestamp) <= nowEpoch * 1000),
  "no recent watchdog Lambda invocation metric");
  return { taskDefinitionArn: params.OwnerTaskDefinitionArn, clusterArn: out.OwnerClusterArn };
}

function aws(region, service, operation, ...args) {
  return JSON.parse(execFileSync("aws", [service, operation, "--region", region,
    ...args, "--output", "json", "--no-cli-pager"], { encoding: "utf8",
    timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }));
}
export function readOwnerWatchdogHealth(stackName, region) {
  assert(/^openapply-staging-[a-z0-9-]{1,80}$/.test(stackName), "invalid stack name");
  assert(/^[a-z]{2}-[a-z]+-[0-9]$/.test(region), "invalid region");
  const stack = aws(region, "cloudformation", "describe-stacks", "--stack-name", stackName).Stacks?.[0];
  assert(stack, "watchdog stack is unavailable");
  const accountId = /^arn:aws:cloudformation:[^:]+:([0-9]{12}):/.exec(stack.StackId)?.[1];
  assert(accountId, "watchdog account is unavailable");
  const resources = aws(region, "cloudformation", "describe-stack-resources", "--stack-name", stackName);
  const out = outputsOf(stack);
  const ruleName = resources.StackResources?.find(row => row.LogicalResourceId === "OwnerStopRule")?.PhysicalResourceId;
  const functionName = resources.StackResources?.find(row => row.LogicalResourceId === "OwnerStopFunction")?.PhysicalResourceId;
  assert(ruleName && functionName && out.HealthAlarmTopicArn, "watchdog health resources are unavailable");
  const names = Object.keys(alarmSpecs).map(key => out[key]);
  assert(names.every(Boolean), "alarm names are unavailable");
  const nowEpoch = Math.floor(Date.now() / 1000);
  const subscriptions = aws(region, "sns", "list-subscriptions-by-topic",
    "--topic-arn", out.HealthAlarmTopicArn);
  const confirmed = subscriptions.Subscriptions?.filter(sub => sub.Protocol === "email"
    && sub.Endpoint === paramsOf(stack).AlertEmail
    && sub.SubscriptionArn?.startsWith(`arn:aws:sns:${region}:${accountId}:`)) ?? [];
  assert(confirmed.length === 1, "confirmed alert subscription is unavailable");
  return { stack, resources, accountId, region, nowEpoch,
    alarms: aws(region, "cloudwatch", "describe-alarms", "--alarm-names", ...names).MetricAlarms,
    topic: aws(region, "sns", "get-topic-attributes", "--topic-arn", out.HealthAlarmTopicArn),
    subscriptions,
    subscriptionAttributes: aws(region, "sns", "get-subscription-attributes",
      "--subscription-arn", confirmed[0].SubscriptionArn),
    rule: aws(region, "events", "describe-rule", "--name", ruleName),
    targets: aws(region, "events", "list-targets-by-rule", "--rule", ruleName),
    lambda: aws(region, "lambda", "get-function-configuration", "--function-name", functionName),
    lambdaPolicy: aws(region, "lambda", "get-policy", "--function-name", functionName),
    invocationMetrics: aws(region, "cloudwatch", "get-metric-statistics",
      "--namespace", "AWS/Lambda", "--metric-name", "Invocations",
      "--dimensions", `Name=FunctionName,Value=${functionName}`,
      "--start-time", new Date((nowEpoch - 300) * 1000).toISOString(),
      "--end-time", new Date(nowEpoch * 1000).toISOString(),
      "--period", "60", "--statistics", "Sum"),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = assertOwnerWatchdogHealth(readOwnerWatchdogHealth(process.argv[2], process.argv[3]));
    process.stdout.write(`Owner watchdog healthy for ${result.taskDefinitionArn}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
