# Synthetic owner VPC observability

`deploy/aws/synthetic-owner-observability-staging.yaml` is **disabled by default**. It imports the dedicated synthetic owner VPC and private subnet from `synthetic-owner-dns-boundary-staging.yaml`. It creates no VPC, task, route, NAT gateway, or public endpoint. When explicitly enabled in a staging change set, it creates:

- A Route 53 Resolver query logging configuration associated with only the dedicated owner VPC, sent to a CloudWatch Logs group with three-day retention.
- An `ALL` traffic VPC Flow Log for the dedicated owner private subnet, sent to a separate CloudWatch Logs group with three-day retention and one-minute aggregation.
- A flow log delivery role restricted to the flow log service, this AWS account and region, and the exact flow log group ARN for writes. It has account-wide `logs:DescribeLogGroups` read access because that API has no resource-level scope. The log group is pre-created, so the role cannot create log groups. Resolver uses the AWS-managed `AWSServiceRoleForRoute53Resolver` service-linked role; no custom account-wide Resolver writer is created.

The stack outputs the VPC and subnet IDs, both log group names and ARNs, the Resolver config and association IDs, and the Flow Log ID. Its log group names include the stack name to avoid collisions between staging drills.

## Review and activation sequence

1. Confirm the dedicated DNS boundary and private services stacks are complete and pass their read-only preflight. Verify the DNS Firewall association priority is `101`, status `COMPLETE`, fail-open disabled, and no extra direct or Profile associations exist. Do not run a synthetic task before these checks.
2. Review the CloudFormation change set with `EnableSyntheticOwnerObservability=true` and `CAPABILITY_IAM`; it should contain only the six logging resources in this template. The default `false` creates none of them.
3. After a separately authorized deployment, make one harmless, unique DNS query and one connection to an approved private endpoint from a short-lived **synthetic** owner task. Verify new events in both log groups. Use a unique name because Resolver caches repeated queries. Then run:

   ```sh
   node scripts/aws-owner-observability-preflight.mjs \
     openapply-staging-synthetic-owner-observability \
     openapply-staging-synthetic-owner-dns us-east-1
   ```

   The preflight reads the live stack, boundary stack, Resolver config/association, Flow Log, both log groups, and flow delivery role. It fails if delivery status, retention, or permissions differ. Check the records themselves before any negative-egress probe: the preflight proves configuration, not event arrival. Then verify a subnet flow record for a rejected outbound connection during the negative probe.
4. Record log stream, event timestamp, `vpc_id`, query name/response/firewall action, and the corresponding flow `interface-id`, source/destination, ports, action, and time window. Redact any tokens or account identifiers before attaching evidence. A Flow Log alone cannot show queries sent to Amazon DNS; use the Resolver log for that observation.

## Cleanup order

Stop and verify all synthetic owner tasks are stopped. Export a redacted evidence summary before the three-day TTL. Delete the observability stack, which removes the Resolver association before its config and log group and removes the Flow Log before its delivery role/group. Confirm the stack and its log groups are gone. Then remove the owner runtime/private-services stacks and finally the dedicated DNS boundary stack; the observability stack imports its VPC and subnet and must be removed first. The AWS-managed Resolver service-linked role is account shared and is not deleted by this template. If stack deletion fails, inspect the specific CloudFormation resource event before removing any dependency manually.

This stack is staging evidence plumbing. It does not authorize real employer traffic, submissions, or production rollout. CloudWatch Logs ingestion and storage, Resolver query logging, and VPC Flow Logs may incur usage charges while enabled, even with short retention.
