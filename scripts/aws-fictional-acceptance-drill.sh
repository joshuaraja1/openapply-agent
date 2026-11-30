#!/usr/bin/env bash
set -euo pipefail

# Read-only by default. --run starts one billed Fargate task after CI and review.
if [[ $# -lt 2 || $# -gt 3 || ( $# -eq 3 && $3 != --run ) ]]; then
  echo "Usage: $0 <browser-smoke-stack> <private-subnet-id> [--run]" >&2
  exit 2
fi
for command in aws jq; do command -v "$command" >/dev/null || { echo "Missing $command" >&2; exit 2; }; done

stack=$1
subnet=$2
region=${AWS_REGION:-us-east-1}
[[ $subnet =~ ^subnet-[a-f0-9]+$ ]] || { echo "Invalid subnet ID" >&2; exit 2; }
aws_cmd=(aws --region "$region")
output() {
  "${aws_cmd[@]}" cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
cluster=$(output ClusterArn)
security_group=$(output EgressOnlySecurityGroupId)
task_definition=$(output FictionalAcceptanceTaskDefinitionArn)
[[ $cluster == arn:aws:ecs:*:cluster/* && $security_group =~ ^sg-[a-f0-9]+$ \
  && $task_definition == arn:aws:ecs:*:task-definition/* ]] || {
  echo "Fictional task definition is absent; update the reviewed stack with a digest-pinned image first" >&2
  exit 1
}

task_json=$("${aws_cmd[@]}" ecs describe-task-definition --task-definition "$task_definition" \
  --query taskDefinition --output json)
echo "$task_json" | jq -e '
  (.taskRoleArn == null)
  and (.requiresCompatibilities | index("FARGATE") != null)
  and (.containerDefinitions | length == 1)
  and (.containerDefinitions[0] | .name == "fictional-acceptance"
    and (.image | test("^[0-9]{12}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com/.+@sha256:[a-f0-9]{64}$"))
    and (.environment | any(.name == "OPENAPPLY_CLOUD_TASK_MODE" and .value == "fictional-acceptance"))
    and (.environment | any(.name == "OPENAPPLY_CLOUD_ACCEPTANCE_ONLY" and .value == "1"))
    and (.environment | any(.name == "OPENAPPLY_SUBMISSION_MODE" and .value == "disabled")))
' >/dev/null || { echo "Task definition failed the fictional-only, digest, or no-task-role checks" >&2; exit 1; }

echo "Reviewed one-off task: $task_definition"
echo "Cluster: $cluster; private subnet: $subnet; security group: $security_group"
if [[ ${3:-} != --run ]]; then
  echo "Read-only preflight complete. Pass --run only after CI, review, and the stack update."
  exit 0
fi

running=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --desired-status RUNNING \
  --query 'length(taskArns)' --output text)
pending=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --desired-status PENDING \
  --query 'length(taskArns)' --output text)
[[ $running == 0 && $pending == 0 ]] || {
  echo "Cluster is not at zero tasks; wait for other staging work to finish" >&2
  exit 1
}
echo "Starting from 0 RUNNING and 0 PENDING tasks. Maximum drill lifetime: 10 minutes."
run_id="fictional-$(date +%s)-${RANDOM}${RANDOM}"
task_arn=''
cleanup() {
  local original_status=$?
  trap - EXIT
  local -a tasks=()
  local discovered='' task task_status='' running_now='' pending_now='' cleanup_failed=0
  [[ -n $task_arn ]] && tasks+=("$task_arn")
  # A lost RunTask response leaves no known ARN. Retry startedBy while ECS
  # converges; report the marker if the control plane cannot be reconciled.
  for _ in {1..12}; do
    if discovered=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --started-by "$run_id" \
      --output json 2>/dev/null | jq -r '.taskArns[]?'); then
      if [[ -n $discovered ]]; then
        while IFS= read -r task; do [[ -n $task ]] && tasks+=("$task"); done <<< "$discovered"
        break
      fi
    fi
    [[ -n $task_arn ]] && break
    sleep 5
  done
  for task in "${tasks[@]}"; do
    task_status=''
    for _ in {1..12}; do
      task_status=$("${aws_cmd[@]}" ecs describe-tasks --cluster "$cluster" --tasks "$task" \
        --query 'tasks[0].lastStatus' --output text 2>/dev/null) || task_status=''
      [[ $task_status == STOPPED ]] && break
      "${aws_cmd[@]}" ecs stop-task --cluster "$cluster" --task "$task" \
        --reason 'Fictional acceptance drill cleanup' >/dev/null 2>&1 || true
      sleep 5
    done
    if [[ $task_status != STOPPED ]]; then
      echo "Could not confirm task stopped: $task" >&2
      cleanup_failed=1
    fi
  done
  for _ in {1..12}; do
    running_now=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --desired-status RUNNING \
      --query 'length(taskArns)' --output text 2>/dev/null) || running_now=''
    pending_now=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --desired-status PENDING \
      --query 'length(taskArns)' --output text 2>/dev/null) || pending_now=''
    [[ $running_now == 0 && $pending_now == 0 ]] && break
    sleep 5
  done
  [[ $running_now == 0 && $pending_now == 0 ]] || {
    echo "Cluster did not return to zero; inspect ECS startedBy=$run_id immediately" >&2
    cleanup_failed=1
  }
  [[ -n ${log_file:-} ]] && rm -f "$log_file"
  if (( cleanup_failed )); then exit 1; fi
  return "$original_status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
run_json=$("${aws_cmd[@]}" ecs run-task --cluster "$cluster" --launch-type FARGATE \
  --task-definition "$task_definition" --count 1 --started-by "$run_id" --client-token "$run_id" \
  --network-configuration "awsvpcConfiguration={subnets=[$subnet],securityGroups=[$security_group],assignPublicIp=DISABLED}" \
  --output json)
task_arn=$(echo "$run_json" | jq -r '.tasks[0].taskArn // empty')
[[ -n $task_arn && $(echo "$run_json" | jq '.failures | length') == 0 ]] || {
  echo "ECS did not start exactly one fictional task" >&2
  exit 1
}
task_id=${task_arn##*/}
echo "Started one fictional task: $task_id"

deadline=$((SECONDS + 600))
while (( SECONDS < deadline )); do
  state=$("${aws_cmd[@]}" ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" \
    --query 'tasks[0].lastStatus' --output text)
  [[ $state == STOPPED ]] && break
  sleep 10
done
[[ ${state:-} == STOPPED ]] || { echo "Task exceeded 10 minutes; stopping it" >&2; exit 1; }
exit_code=$("${aws_cmd[@]}" ecs describe-tasks --cluster "$cluster" --tasks "$task_arn" \
  --query "tasks[0].containers[?name=='fictional-acceptance'].exitCode | [0]" --output text)
[[ $exit_code == 0 ]] || { echo "Fictional task exited with code $exit_code" >&2; exit 1; }

log_group=$(echo "$task_json" | jq -r '.containerDefinitions[0].logConfiguration.options["awslogs-group"]')
log_prefix=$(echo "$task_json" | jq -r '.containerDefinitions[0].logConfiguration.options["awslogs-stream-prefix"]')
log_stream="$log_prefix/fictional-acceptance/$task_id"
log_file=$(mktemp)
for _ in 1 2 3 4 5 6; do
  "${aws_cmd[@]}" logs get-log-events --log-group-name "$log_group" \
    --log-stream-name "$log_stream" --query 'events[].message' --output text > "$log_file" 2>/dev/null || true
  grep -Fq 'Fixture A parked for a simulated challenge; B submitted' "$log_file" && break
  sleep 5
done
grep -Fq 'Fixture A parked for a simulated challenge; B submitted' "$log_file" || {
  rm -f "$log_file"; echo "Missing A/B recovery log evidence" >&2; exit 1;
}
grep -Fq '"application-a": 1' "$log_file" && grep -Fq '"application-b": 1' "$log_file" || {
  rm -f "$log_file"; echo "Missing exactly-once fictional Submit evidence" >&2; exit 1;
}
rm -f "$log_file"
running=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --desired-status RUNNING \
  --query 'length(taskArns)' --output text)
pending=$("${aws_cmd[@]}" ecs list-tasks --cluster "$cluster" --desired-status PENDING \
  --query 'length(taskArns)' --output text)
[[ $running == 0 && $pending == 0 ]] || { echo "Cluster did not return to zero tasks" >&2; exit 1; }
echo "Fictional Fargate proof passed: 0 -> 1 -> 0 tasks; A and B each submitted once to the loopback fixture."
