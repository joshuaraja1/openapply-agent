# Owner-material broker network staging evidence — 2026-11-30

The reviewed `openapply-staging-owner-material-broker-network` CloudFormation
change set completed in account `205064803661`, region `us-east-1`. It created
one private `/24` subnet, one associated route table, two security groups,
S3 and DynamoDB gateway endpoints, and KMS and Secrets Manager interface
endpoints. The dedicated staging Ed25519 signing secret was generated in
memory and stored in AWS Secrets Manager; its private key was neither printed
nor written to a local or repository file. Its public key SHA-256 is
`5f883c2e366b129f6bf6b28504a6d9db8d29825177cadafd60baa84dac1e6b45`.

Read-back checks found `CREATE_COMPLETE` for every resource. The subnet has
`MapPublicIpOnLaunch=false`. Its route table has only the VPC local route and
the two gateway prefix-list routes. The broker security group allows outbound
TCP 443 only to the data endpoint security group and the regional S3/DynamoDB
prefix lists; it has no inbound rule. The data endpoint security group accepts
TCP 443 only from the broker group. Both interface endpoints have
`PrivateDnsEnabled=false`. Their endpoint-specific hostnames resolve to their
own ENI addresses inside the broker subnet.

A temporary Node 22 Lambda with this subnet and broker security group tested
network reachability from **inside AWS**. It established trusted TLS sessions
to the endpoint-specific KMS and Secrets Manager hosts, and to the regional
S3 and DynamoDB hosts through the gateway routes. A public
`example.com:443` connection timed out. The probe made no employer request,
read no applicant data, and did not invoke the signing secret. The probe
function and CloudWatch log group were deleted after the test. Its temporary
IAM role must remain until AWS releases the Lambda-managed ENI; then detach
`AWSLambdaVPCAccessExecutionRole` and delete the role.

This proves the configured DNS, TLS, and route behavior for a disposable
probe. It does **not** prove that the owner-material broker Lambda can perform
its scoped S3/DynamoDB/KMS/Secrets Manager operations or that the isolated ECS
task can reach the private read and broker APIs. Those joined cloud tests and
crash/deletion drills remain before enabling real submission.

[AWS PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/) lists
an hourly and data-processing charge for interface endpoints. At the
published US East rate of about $0.01 per endpoint-hour, the two new
single-AZ endpoints cost about $14.40 in a 30-day month plus usage. [AWS
documents no additional charge for S3/DynamoDB gateway
endpoints](https://docs.aws.amazon.com/vpc/latest/privatelink/gateway-endpoints.html).
The staging signing secret is about $0.40/month plus API calls at
[AWS Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/).
The existing NAT gateway is a separate recurring cost. To roll back, first
delete any dependent broker/launcher stacks, then delete this network stack;
leave shared staging tables, bucket, key, and VPC intact. The signing secret
has its own deletion/recovery policy and is not part of this network stack.
