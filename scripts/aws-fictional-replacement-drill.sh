#!/usr/bin/env bash
set -euo pipefail

revision=${1:?Pass the full source commit built for the staging drill}
[[ $revision =~ ^[0-9a-f]{40}$ || $revision =~ ^site-browser-fixture-[0-9a-f]{20}$ ]] || exit 2
region=us-east-1
storage=${OPENAPPLY_FIXTURE_STORAGE_STACK:-openapply-staging-fictional-replacement-storage}
browser=openapply-staging-browser-smoke
egress=openapply-staging-browser-egress
out() {
  aws cloudformation describe-stacks --region "$region" --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}
cluster=$(out "$browser" ClusterArn)
base=$(out "$browser" FictionalAcceptanceTaskDefinitionArn)
repo=$(out "$browser" RepositoryUri)
subnet=$(out "$egress" PrivateSubnetId)
sg=$(out "$storage" TaskSecurityGroupId)
fs=$(out "$storage" FileSystemId)
ap=$(out "$storage" AccessPointId)
role=$(out "$storage" TaskRoleArn)
digest=$(aws ecr describe-images --region "$region" --repository-name "${repo##*/}" \
  --image-ids imageTag="$revision" --query 'imageDetails[0].imageDigest' --output text)
[[ $digest =~ ^sha256:[0-9a-f]{64}$ && $fs == fs-* && $ap == fsap-* ]] || exit 2
tmp=$(mktemp -d)
definition=''
active=''
cleanup() {
  if [[ -n $active ]]; then
    aws ecs stop-task --region "$region" --cluster "$cluster" --task "$active" \
      --reason 'Fictional replacement drill cleanup' >/dev/null || true
  fi
  if [[ -n $definition ]]; then
    aws ecs deregister-task-definition --region "$region" --task-definition "$definition" >/dev/null || true
  fi
  rm -f "$tmp/task.json" "$tmp/result.json"
  rmdir "$tmp"
}
trap cleanup EXIT
aws ecs describe-task-definition --region "$region" --task-definition "$base" --query taskDefinition --output json |
  jq --arg image "$repo@$digest" --arg role "$role" --arg fs "$fs" --arg ap "$ap" '
    {family:"openapply-staging-fictional-replacement",executionRoleArn,taskRoleArn:$role,
      containerDefinitions,networkMode,requiresCompatibilities,cpu,memory,runtimePlatform,
      volumes:[{name:"fixture",efsVolumeConfiguration:{
        fileSystemId:$fs,transitEncryption:"ENABLED",authorizationConfig:{accessPointId:$ap,iam:"ENABLED"}}}]}
    | .containerDefinitions[0] |= (.image=$image
      | .mountPoints=[{sourceVolume:"fixture",containerPath:"/work/shared",readOnly:false}]
      | .environment=[{name:"OPENAPPLY_CLOUD_TASK_MODE",value:"fictional-replacement"},
        {name:"OPENAPPLY_CLOUD_ACCEPTANCE_ONLY",value:"1"},
        {name:"OPENAPPLY_SUBMISSION_MODE",value:"disabled"},
        {name:"OPENAPPLY_FIXTURE_SHARED_DIR",value:"/work/shared"}])' > "$tmp/task.json"
definition=$(aws ecs register-task-definition --region "$region" --cli-input-json "file://$tmp/task.json" \
  --query taskDefinition.taskDefinitionArn --output text)
first_id=''
for phase in park resume; do
  overrides=$(jq -nc --arg phase "$phase" '{containerOverrides:[{name:"fictional-acceptance",environment:[{name:"OPENAPPLY_FIXTURE_PHASE",value:$phase}]}]}')
  aws ecs run-task --region "$region" --cluster "$cluster" --task-definition "$definition" --launch-type FARGATE \
    --network-configuration "awsvpcConfiguration={subnets=[$subnet],securityGroups=[$sg],assignPublicIp=DISABLED}" \
    --overrides "$overrides" --output json > "$tmp/result.json"
  active=$(jq -er 'select((.failures|length)==0) | .tasks[0].taskArn' "$tmp/result.json")
  id=${active##*/}
  printf '%s task: %s\n' "$phase" "$id"
  aws ecs wait tasks-stopped --region "$region" --cluster "$cluster" --tasks "$active"
  exit_code=$(aws ecs describe-tasks --region "$region" --cluster "$cluster" --tasks "$active" \
    --query 'tasks[0].containers[?name==`fictional-acceptance`].exitCode | [0]' --output text)
  active=''
  [[ $exit_code == 0 ]] || exit 1
  evidence=$(aws logs get-log-events --region "$region" --log-group-name /openapply/staging/browser-smoke \
    --log-stream-name "fictional-acceptance/fictional-acceptance/$id" --query 'events[].message' --output json |
    jq -cer --arg phase "$phase" '[.[] | (fromjson? // empty) | select(.phase==$phase)] | select(length==1) | .[0]')
  if [[ $phase == park ]]; then
    jq -e '.stage=="WAITING_HUMAN" and .receipt==null and .browserSessionSaved==true and .unsavedEditSaved==true' <<< "$evidence" >/dev/null
    first_id=$id
  else
    [[ $id != "$first_id" ]]
    jq -e '.stage=="SUBMITTED" and .submissionRequests==1 and .browserSessionRestored==true and .unsavedEditRestored==true and (.receipt|startswith("FIX-"))' <<< "$evidence" >/dev/null
    jq -r '"Receipt: "+.receipt' <<< "$evidence"
  fi
done
