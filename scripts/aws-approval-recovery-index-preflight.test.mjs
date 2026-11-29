import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessApprovalRecoveryIndex } from './aws-approval-recovery-index-preflight.mjs';

function fixture() {
  return {
    table: { TableName: 'openapply-staging-run-ledger', TableStatus: 'ACTIVE',
      BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
      AttributeDefinitions: [
        { AttributeName: 'approvalRecoveryPk', AttributeType: 'S' },
        { AttributeName: 'approvalRecoveryDue', AttributeType: 'N' },
      ],
      GlobalSecondaryIndexes: [{ IndexName: 'ApprovalRecoveryDueIndex', IndexStatus: 'ACTIVE',
        KeySchema: [{ AttributeName: 'approvalRecoveryPk', KeyType: 'HASH' },
          { AttributeName: 'approvalRecoveryDue', KeyType: 'RANGE' }],
        Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: [
          'candidateId', 'runId', 'promptId', 'artifactId', 'recoveryPass',
        ] } }],
    },
    owner: { PhysicalResourceId: 'openapply-staging-run-ledger',
      ResourceType: 'AWS::DynamoDB::Table', ResourceStatus: 'UPDATE_COMPLETE' },
  };
}

test('accepts only the exact active CloudFormation-owned sparse due index', () => {
  const { table, owner } = fixture();
  assert.equal(assessApprovalRecoveryIndex(table, owner).ready, true);
});

test('rejects a wrong owner, key, projection, or incomplete backfill', () => {
  const { table, owner } = fixture();
  owner.PhysicalResourceId = 'another-table';
  table.AttributeDefinitions[1].AttributeType = 'S';
  table.GlobalSecondaryIndexes[0].KeySchema.reverse();
  table.GlobalSecondaryIndexes[0].Projection.NonKeyAttributes.pop();
  table.GlobalSecondaryIndexes[0].IndexStatus = 'CREATING';
  const result = assessApprovalRecoveryIndex(table, owner);
  assert.equal(result.ready, false);
  for (const gate of ['cloudformation-owner', 'key-types', 'index-active',
    'index-keys', 'projection']) {
    assert.equal(result.checks.find(item => item.gate === gate)?.ok, false);
  }
});
