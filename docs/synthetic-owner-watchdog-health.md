# Synthetic owner watchdog health gate

The independent ECS stop watchdog is scheduled once per minute. An enabled rule
alone does not prove that the stop Lambda is running or that a person will hear
about missed invocations. The optional health resources in
`synthetic-owner-stop-watchdog-staging.yaml` are **disabled by default**.
When enabled, the stack creates a dedicated SNS topic, one email subscription,
an exact-source topic policy, and four alarms:

| Alarm | Signal | Missing data |
| --- | --- | --- |
| Missed invocation | No watchdog Lambda invocation in three consecutive one-minute periods | Breaching |
| Lambda error | One or more handler errors | Not breaching |
| Lambda throttle | One or more rejected invocation requests | Not breaching |
| EventBridge failure | One or more permanently failed target invocations | Not breaching |

EventBridge only emits `FailedInvocations` when nonzero, and Lambda throttles
do not count as handler invocations. These therefore need separate alarms.
The notification topic permits `cloudwatch.amazonaws.com` to publish only
from the four exact alarm ARNs and the same AWS account. Alarm and recovery
transitions go to the topic. The email subscription must be confirmed by its
recipient; CloudFormation completion alone is insufficient.

## Activation

1. Review a change set with
   `EnableSyntheticOwnerStopWatchdog=true`,
   `EnableSchedule=true`, `EnableWatchdogHealthAlarms=true`, and
   `AlertEmail=<monitored address>`. The currently deployed watchdog has
   health alarms disabled; this change must not be applied during a running
   synthetic task without checking the new rule and Lambda revision afterward.
2. Confirm the SNS email subscription. Let the scheduled Lambda run long enough
   for three one-minute periods to reach CloudWatch. Run
   `node scripts/aws-owner-watchdog-health-preflight.mjs openapply-staging-synthetic-owner-stop-watchdog us-east-1`.
   The preflight requires owned alarm resources in `OK`, a current Lambda
   invocation metric, enabled EventBridge rule, exact current task revision,
   a confirmed unfiltered email subscription, and the exact SNS publish policy.
3. Send a controlled test alarm and confirm that the monitored address receives
   it, then return the alarm to its metric state. Record the delivery time and
   alert recipient in private staging evidence. A confirmed subscription and
   healthy alarm state do not themselves prove inbox delivery.
4. Require this preflight immediately before **each** synthetic owner launch.
   If it fails or an alarm is in `ALARM` or `INSUFFICIENT_DATA`, do not launch.
   Existing tasks still rely on the separate PID-1 limit if EventBridge delivery
   fails, so this alarm is detection and an operator response path, not a
   hard real-time stop guarantee.

The read-only preflight does not create resources or send an email. To remove
the alarms and topic after a drill, update the watchdog stack with
`EnableWatchdogHealthAlarms=false` before deleting the watchdog stack.

AWS references: [EventBridge rule metrics](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-monitoring.html),
[Lambda invocation metrics](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-metrics-types.html),
[CloudWatch missing data](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarms-and-missing-data.html),
and [alarm SNS notifications](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Notify_Users_Alarm_Changes.html).
