# Owner-material broker network preflight

`deploy/aws/owner-material-broker-network-staging.yaml` defines a separate,
disabled-by-default subnet for the owner-material broker Lambda. It creates
an associated route table with no default route, gateway endpoints for the
private artifact S3 bucket and the exact DynamoDB tables, and interface
endpoints for the exact artifact KMS key and signing secret. Those interface
endpoints disable VPC-wide private DNS; the stack exports their endpoint-specific
regional URLs and the broker Lambda must use those URLs explicitly. The broker
security group permits outbound HTTPS only to those interfaces and the
regional S3/DynamoDB managed prefix lists. The interface endpoint security
group accepts HTTPS only from the broker group. The existing broker IAM role
still controls operations and the per-run broker still enforces tenant/run
scope; endpoint policy alone does not supply that authorization.

The template defaults to zero resources. The staging network was provisioned
on 2026-11-30 with an explicit reviewed enablement; see
`docs/aws-owner-material-network-evidence-2026-11-30.md`. `BrokerSubnetId` and
`BrokerSecurityGroupId`, `BrokerKmsEndpointUrl`, and
`BrokerSecretsEndpointUrl` are outputs only after explicit reviewed enablement
and are inputs to `owner-material-broker-staging.yaml`. The Lambda configuration
rejects missing, public, wrong-region, or non-TLS endpoint URLs. This subnet is for the
broker Lambda, not the material ECS task. The material task requires the
separate reviewed isolated subnet and private read/broker API endpoints.

Before any enablement, verify that the proposed CIDR is free, VPC DNS support
and DNS hostnames are enabled, the S3 and DynamoDB prefix lists match the
region, the exact table/bucket/key/secret identifiers are correct, and the
change set creates no public route or broad security-group rule. A live
staging probe must prove S3, DynamoDB, KMS, and Secrets Manager access from
the broker subnet and deny public egress. The temporary in-subnet TLS probe
passed, including denied public egress. The actual broker SDK operations
and material ECS task remain untested; no real employer submission is enabled.

The ledger endpoint policy includes item-level `PutItem`, `UpdateItem`, and
`ConditionCheckItem` for the separate material reserve/commit branch.
The entitlement table has read and condition-check access only. AWS authorizes
transactions by these item actions; there is no blanket `TransactWriteItems`
grant. The broker IAM role and per-run service checks must remain narrower
than the endpoint policy.
AWS also requires `dynamodb:DescribeEndpoints` permission in both IAM and the
gateway endpoint policy when that API is requested through a VPC endpoint.

Two interface endpoints incur recurring hourly and data charges while
provisioned. Gateway endpoints have a separate service cost model; review
current AWS pricing before enabling. Delete the broker/launcher stacks first,
then this dedicated network stack when rolling back. Do not delete shared
staging tables, artifacts, keys, or the existing browser VPC.
