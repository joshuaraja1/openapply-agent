#!/usr/bin/env node
/** Read-only gate for the CloudFormation-owned approval recovery due index. */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TABLE = 'openapply-staging-run-ledger';
const INDEX = 'ApprovalRecoveryDueIndex';
const PROJECTED = ['candidateId', 'runId', 'promptId', 'artifactId', 'recoveryPass'];

const exact = (actual, expected) => Array.isArray(actual) && actual.length === expected.length
  && actual.every((value, index) => value === expected[index]);

export function assessApprovalRecoveryIndex(table, owner) {
  const checks = [];
  const add = (gate, ok) => checks.push({ gate, ok: Boolean(ok) });
  const attributes = new Map(table?.AttributeDefinitions?.map(item =>
    [item.AttributeName, item.AttributeType]) ?? []);
  const index = table?.GlobalSecondaryIndexes?.find(item => item.IndexName === INDEX);
  const projected = index?.Projection?.NonKeyAttributes ?? [];
  add('cloudformation-owner', owner?.PhysicalResourceId === TABLE
    && owner?.ResourceType === 'AWS::DynamoDB::Table'
    && ['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(owner?.ResourceStatus));
  add('table', table?.TableName === TABLE && table?.TableStatus === 'ACTIVE'
    && table?.BillingModeSummary?.BillingMode === 'PAY_PER_REQUEST');
  add('key-types', attributes.get('approvalRecoveryPk') === 'S'
    && attributes.get('approvalRecoveryDue') === 'N');
  add('index-active', index?.IndexStatus === 'ACTIVE');
  add('index-keys', exact(index?.KeySchema?.map(item =>
    `${item.KeyType}:${item.AttributeName}`),
  ['HASH:approvalRecoveryPk', 'RANGE:approvalRecoveryDue']));
  add('projection', index?.Projection?.ProjectionType === 'INCLUDE'
    && exact([...projected].sort(), [...PROJECTED].sort()));
  return { scope: 'approval-recovery-index-only', ready: checks.every(item => item.ok), checks };
}

function awsJson(region, args) {
  return JSON.parse(execFileSync('aws', [args[0], args[1], '--region', region,
    ...args.slice(2), '--output', 'json'], { encoding: 'utf8', timeout: 20_000 }));
}

function main(args) {
  const index = args.indexOf('--region');
  const region = index < 0 ? 'us-east-1' : args[index + 1];
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(region ?? '')) {
    throw new Error('Usage: node scripts/aws-approval-recovery-index-preflight.mjs [--region us-east-1] [--json]');
  }
  const table = awsJson(region, ['dynamodb', 'describe-table', '--table-name', TABLE]).Table;
  const owner = awsJson(region, ['cloudformation', 'describe-stack-resource',
    '--stack-name', 'openapply-staging-control-plane', '--logical-resource-id', 'RunLedger'])
    .StackResourceDetail;
  const result = assessApprovalRecoveryIndex(table, owner);
  if (args.includes('--json')) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else for (const check of result.checks) {
    process.stdout.write(`${check.ok ? 'PASS' : 'BLOCK'} ${check.gate}\n`);
  }
  process.exitCode = result.ready ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
