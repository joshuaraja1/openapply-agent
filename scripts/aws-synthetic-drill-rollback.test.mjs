import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { updateParameters, reconcileThenRestore, parseAwsJson } from './aws-synthetic-drill-rollback.mjs';

test('rollback accepts an empty DynamoDB slot read but rejects other empty AWS responses', () => {
  assert.deepEqual(parseAwsJson(['dynamodb', 'get-item'], ''), {});
  assert.deepEqual(parseAwsJson(['dynamodb', 'get-item'], '{"Item":{"pk":{"S":"x"}}}'),
    { Item: { pk: { S: 'x' } } });
  assert.throws(() => parseAwsJson(['ecs', 'list-tasks'], ''), SyntaxError);
});

test('rollback replaces only requested launcher parameters', () => {
  const current = [
    { ParameterKey: 'MaxConcurrentBrowserTasks', ParameterValue: '2' },
    { ParameterKey: 'EcsTaskDefinitionArn', ParameterValue: 'synthetic' },
    { ParameterKey: 'DeletionStopGateReady', ParameterValue: 'true' },
  ];
  assert.deepEqual(updateParameters(current, {
    MaxConcurrentBrowserTasks: '1', EcsTaskDefinitionArn: 'preview',
  }), [
    { ParameterKey: 'MaxConcurrentBrowserTasks', ParameterValue: '1' },
    { ParameterKey: 'EcsTaskDefinitionArn', ParameterValue: 'preview' },
    { ParameterKey: 'DeletionStopGateReady', UsePreviousValue: true },
  ]);
  assert.throws(() => updateParameters(current, { Unknown: 'value' }), /unavailable/);
});

test('rollback waits for occupied second-slot reconciliation before lowering capacity', async () => {
  const calls = [];
  await reconcileThenRestore(
    () => { calls.push('stop tasks'); },
    () => { calls.push('wait SLOT#0 and SLOT#1 clear'); },
    () => { calls.push('restore preview capacity one'); });
  assert.deepEqual(calls, ['stop tasks', 'wait SLOT#0 and SLOT#1 clear',
    'restore preview capacity one']);
});

test('rollback preserves two-slot reconciliation after stop or slot failure', async () => {
  const calls = [];
  await assert.rejects(reconcileThenRestore(
    () => { calls.push('stop tasks'); },
    () => { calls.push('wait slots'); throw new Error('SLOT#1 occupied'); },
    () => { calls.push('restore preview capacity one'); }), /SLOT#1 occupied/);
  assert.deepEqual(calls, ['stop tasks', 'wait slots']);
});
