import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const taskArn = 'arn:aws:ecs:us-east-1:123456789012:task/openapply-staging-browser/fictional-task';

function runDrill(mode) {
  const directory = mkdtempSync(join(tmpdir(), 'openapply-fictional-drill-'));
  const callsPath = join(directory, 'calls.jsonl');
  const statePath = join(directory, 'state.json');
  writeFileSync(statePath, JSON.stringify({ lookups: 0, taskStarted: false, taskStopped: false }));
  const awsPath = join(directory, 'aws');
  writeFileSync(awsPath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AWS_CALLS, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_AWS_STATE, 'utf8'));
const save = () => fs.writeFileSync(process.env.FAKE_AWS_STATE, JSON.stringify(state));
const has = (value) => args.includes(value);
const query = args[args.indexOf('--query') + 1] || '';
const taskArn = ${JSON.stringify(taskArn)};
const reply = (value) => process.stdout.write(String(value) + '\\n');
if (has('describe-stacks')) {
  if (query.includes('ClusterArn')) reply('arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging-browser');
  else if (query.includes('EgressOnlySecurityGroupId')) reply('sg-0123456789abcdef0');
  else if (query.includes('FictionalAcceptanceTaskDefinitionArn')) reply('arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-fictional:1');
  else process.exit(3);
} else if (has('describe-task-definition')) {
  reply(JSON.stringify({
    taskRoleArn: null,
    requiresCompatibilities: ['FARGATE'],
    containerDefinitions: [{
      name: 'fictional-acceptance',
      image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/openapply@sha256:' + 'a'.repeat(64),
      environment: [
        { name: 'OPENAPPLY_CLOUD_TASK_MODE', value: 'fictional-acceptance' },
        { name: 'OPENAPPLY_CLOUD_ACCEPTANCE_ONLY', value: '1' },
        { name: 'OPENAPPLY_SUBMISSION_MODE', value: 'disabled' },
      ],
    }],
  }));
} else if (has('run-task')) {
  state.taskStarted = true;
  save();
  process.stderr.write('Simulated lost RunTask response\\n');
  process.exit(255);
} else if (has('list-tasks') && has('--started-by')) {
  state.lookups += 1;
  save();
  reply(JSON.stringify({ taskArns: state.lookups >= 2 ? [taskArn] : [] }));
} else if (has('list-tasks')) {
  reply(state.taskStarted && !state.taskStopped && has('RUNNING') ? '1' : '0');
} else if (has('describe-tasks')) {
  reply(state.taskStopped ? 'STOPPED' : 'RUNNING');
} else if (has('stop-task')) {
  if (!args.includes(taskArn)) process.exit(4);
  state.taskStopped = true;
  save();
  reply('{}');
} else {
  process.stderr.write('Unexpected fake AWS call: ' + args.join(' ') + '\\n');
  process.exit(3);
}
`);
  chmodSync(awsPath, 0o755);
  try {
    const result = spawnSync('bash', [
      'scripts/aws-fictional-acceptance-drill.sh',
      'openapply-browser-smoke',
      'subnet-0123456789abcdef0',
      ...(mode === 'run' ? ['--run'] : []),
    ], {
      cwd: repository,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        FAKE_AWS_CALLS: callsPath,
        FAKE_AWS_STATE: statePath,
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    const calls = readFileSync(callsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    return { result, calls, state };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('default preflight is read only', () => {
  const { result, calls, state } = runDrill('preflight');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Read-only preflight complete/);
  assert.equal(state.taskStarted, false);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.ok(call.includes('describe-stacks') || call.includes('describe-task-definition'), `unexpected AWS call: ${call.join(' ')}`);
  }
});

test('lost RunTask response discovers and stops task before returning cluster to zero', () => {
  const { result, calls, state } = runDrill('run');
  assert.equal(result.status, 255, result.stderr);
  assert.equal(state.taskStarted, true);
  assert.ok(state.lookups >= 2, 'cleanup must retry startedBy after an empty result');
  assert.equal(state.taskStopped, true, 'cleanup must stop the discovered task');
  assert.ok(calls.some((call) => call.includes('stop-task') && call.includes(taskArn)));
  const stopIndex = calls.findIndex((call) => call.includes('stop-task'));
  assert.ok(calls.slice(stopIndex + 1).some((call) => call.includes('list-tasks') && call.includes('RUNNING')),
    'cleanup must verify the cluster after stopping the task');
});
