#!/usr/bin/env bash

readonly aws_profile=njit-terraform aws_region=us-east-1
readonly expected_account=010603499490 expected_workspace=default

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

tf() {
  terraform -chdir="$terraform_dir" "$@"
}

aws_cli() {
  aws --profile "$aws_profile" --region "$aws_region" --no-cli-pager "$@"
}

verify_account() {
  local account
  account=$(aws_cli sts get-caller-identity --query Account --output text)
  [[ "$account" == "$expected_account" ]] ||
    fail "AWS account is $account; expected $expected_account."
}

cleanup_operation() {
  if [[ -n "$plan_dir" ]]; then
    rm -f -- "$plan_dir/runtime.tfplan"
    rmdir -- "$plan_dir"
  fi
  rmdir -- "$lock_dir"
}

prepare_operation() {
  local mode=$1 enabled=$2 workspace tool status
  for tool in aws terraform jq; do
    command -v "$tool" >/dev/null || fail "$tool is required."
  done
  [[ -f "$terraform_dir/$mode.tfvars" ]] || fail "Missing $mode.tfvars."

  # Keep injected CLI arguments from changing the saved plan or its application.
  unset TF_CLI_ARGS TF_CLI_ARGS_workspace TF_CLI_ARGS_output TF_CLI_ARGS_plan
  unset TF_CLI_ARGS_show TF_CLI_ARGS_apply
  export AWS_PROFILE="$aws_profile" AWS_REGION="$aws_region" AWS_DEFAULT_REGION="$aws_region"
  export AWS_PAGER='' AWS_CLI_AUTO_PROMPT=off TF_IN_AUTOMATION=1

  verify_account
  workspace=$(tf workspace show)
  [[ "$workspace" == "$expected_workspace" ]] ||
    fail "Terraform workspace is $workspace; expected $expected_workspace."
  export TF_WORKSPACE="$expected_workspace"
  printf 'Verified AWS account %s in %s and Terraform workspace %s.\n' \
    "$expected_account" "$aws_region" "$workspace"

  [[ -d "$terraform_dir/.terraform" ]] || fail 'Run terraform init in infrastructure/terraform first.'
  lock_dir="$terraform_dir/.terraform/runtime-operation.lock"
  mkdir -- "$lock_dir" || fail "Unable to acquire $lock_dir. Check for another startup or shutdown."
  plan_dir=''
  trap cleanup_operation EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  db_identifier=$(tf output -raw rds_instance_identifier) ||
    fail 'The default workspace needs existing persistent infrastructure and its Terraform state.'
  [[ -n "$db_identifier" ]] || fail 'The Terraform RDS identifier is empty.'

  umask 077
  plan_dir=$(mktemp -d "${TMPDIR:-/tmp}/njit-runtime.XXXXXXXX")
  plan_file="$plan_dir/runtime.tfplan"
  plan_result=0
  printf 'Planning with %s.tfvars.\n' "$mode"
  tf plan -input=false -lock-timeout=60s -detailed-exitcode -var-file="$mode.tfvars" \
    -out="$plan_file" || plan_result=$?
  case "$plan_result" in
    0|2) ;;
    *) fail "Terraform plan failed with exit code $plan_result." ;;
  esac
  validate_plan "$enabled"
  if [[ "$enabled" == true ]]; then
    check_runtime_images
  fi
  status=$(rds_status)
  printf 'Current RDS status: %s\n' "$status"
}

validate_plan() {
  local enabled=$1 db_arn
  db_arn="arn:aws:rds:$aws_region:$expected_account:db:$db_identifier"

  # Runtime resources use a feature gate in their Terraform count.
  # Review just the selected plan metadata without storing a second copy of the plan.
  tf show -json "$plan_file" | jq -e --arg account "$expected_account" \
    --arg db_arn "$db_arn" --arg enabled "$enabled" '
      def runtime_address: split("[")[0];
      # Allow the one-time removal of the old public ALB listener ingress.
      def legacy_alb_ingress_removal:
        .change.actions == ["delete"] and
        (.address == "aws_vpc_security_group_ingress_rule.alb_http" or
         .address == "aws_vpc_security_group_ingress_rule.alb_https");
      [.configuration.root_module.resources[]
        | select(any(.count_expression.references[]?;
            . == "var.enable_runtime" or . == "local.backend_enabled" or
            . == "local.checker_enabled" or . == "local.email_worker_enabled"))
        | .address] as $runtime
      | .planned_values.root_module.resources as $planned
      | [.resource_changes[]?
        | select(.mode == "managed" and .change.actions != ["no-op"])
        | select(legacy_alb_ingress_removal | not)
        | (.address | runtime_address) as $address
        | select(($runtime | index($address)) == null or
            ($enabled == "false" and .change.actions != ["delete"]))
        | .address] as $unexpected
      | if .errored == true or .complete == false then
          error("Expected a complete Terraform plan.")
        elif (.variables.enable_runtime.value | tostring) != $enabled then
          error("Unexpected value for enable_runtime.")
        elif (any(.prior_state.values.root_module.resources[];
          .address == "data.aws_caller_identity.current" and .values.account_id == $account) | not) then
          error("The Terraform provider account could not be verified.")
        elif (any($planned[]; .address == "aws_db_instance.database" and .values.arn == $db_arn) | not) then
          error("The Terraform plan does not retain the expected RDS instance.")
        elif ($unexpected | length) != 0 then
          error("Unexpected resource changes: " + ($unexpected | join(", ")))
        elif $enabled == "false" and any($planned[];
          (.address | runtime_address) as $address | ($runtime | index($address)) != null) then
          error("The idle plan would retain application runtime resources.")
        elif $enabled == "true" and (any($planned[]; .address == "aws_ecs_service.frontend[0]") | not) then
          error("The runtime plan does not include the frontend service.")
        elif $enabled == "true" and .variables.enable_email.value == true and
          (any($planned[]; .address == "aws_ecs_service.email_worker[0]") | not) then
          error("The email-enabled runtime plan does not include the email worker service.")
        else true end
    ' >/dev/null || fail 'The saved plan did not pass runtime safety checks.'
}

check_runtime_images() {
  local images image repository tag details digest
  local registry="$expected_account.dkr.ecr.$aws_region.amazonaws.com"
  local tagged_image='^([a-z0-9][a-z0-9._/-]*):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$'

  # Use the task definitions on the saved plan, including unchanged services.
  # Only ECS services start here. The one-shot initializer is omitted.
  images=$(tf show -json "$plan_file" | jq -er '
    .planned_values.root_module.resources as $resources
    | [$resources[] | select(.mode == "managed" and .type == "aws_ecs_service") | .address] as $services
    | [$services[] | sub("^aws_ecs_service[.]"; "aws_ecs_task_definition.") as $task
      | [$resources[] | select(.address == $task)]
      | if length != 1 then error("Missing planned task definition for an ECS service.") else .[0] end
      | (try (.values.container_definitions | fromjson) catch null)
      | if type != "array" or length == 0 then error("Missing planned container definitions.") else .[] end
      | if (.image | type) != "string" or (.image | length) == 0
        then error("Missing planned container image.") else .image end]
    | unique
    | if length == 0 then error("No runtime images were found.") else .[] end
  ') || fail 'Unable to read the runtime images from the saved plan.'

  while IFS= read -r image; do
    if [[ "$image" != "$registry/"* || ! ${image#"$registry/"} =~ $tagged_image ]]; then
      fail 'A planned runtime image is outside the expected registry or has no valid tag.'
    fi
    repository=${BASH_REMATCH[1]}
    tag=${BASH_REMATCH[2]}
    details=$(aws_cli ecr describe-images --registry-id "$expected_account" --repository-name "$repository" \
      --image-ids "imageTag=$tag" --output json) || fail "Unable to verify ECR image $repository:$tag."
    digest=$(jq -er --arg account "$expected_account" --arg repository "$repository" --arg tag "$tag" '
      [.imageDetails[]? | select(.registryId == $account and .repositoryName == $repository
        and (.imageTags | index($tag)) != null and (.imageStatus // "ACTIVE") == "ACTIVE")
        | .imageDigest | select(type == "string" and test("^sha256:[a-f0-9]{64}$"))]
      | if length == 1 then .[0] else empty end
    ' <<< "$details") || fail "ECR image $repository:$tag is unavailable or its digest could not be verified."
    printf 'Verified ECR image %s:%s (%s).\n' "$repository" "$tag" "$digest"
  done <<< "$images"
}

confirm_operation() {
  local confirmation
  printf '%s Type yes to continue: ' "$1"
  if ! IFS= read -r confirmation || [[ "$confirmation" != yes ]]; then
    printf '\nCancelled.\n'
    exit 0
  fi
}

apply_plan() {
  if [[ "$plan_result" == 0 ]]; then
    printf 'Terraform found no runtime changes to apply.\n'
    return
  fi

  verify_account
  printf 'Applying the approved Terraform plan.\n'
  tf apply -input=false -lock-timeout=60s "$plan_file"
}

rds_status() {
  aws_cli rds describe-db-instances --db-instance-identifier "$db_identifier" \
    --query 'DBInstances[0].DBInstanceStatus' --output text
}

ensure_rds_state() {
  local target=$1 source_state action status previous_status='' requested=false
  local deadline=$((SECONDS + 1800))

  case "$target" in
    available) source_state=stopped action=start ;;
    stopped) source_state=available action=stop ;;
    *) fail "Unknown RDS target state $target." ;;
  esac

  while (( SECONDS < deadline )); do
    status=$(rds_status)
    case "$status" in
      "$target") return 0 ;;
      "$source_state")
        if [[ "$requested" == false ]]; then
          verify_account
          printf 'Requesting RDS %s for %s.\n' "$action" "$db_identifier"
          aws_cli rds "$action-db-instance" --db-instance-identifier "$db_identifier" >/dev/null
          requested=true
        fi
        ;;
      starting|stopping|backing-up|maintenance|modifying|rebooting|resetting-master-credentials|\
      storage-optimization|upgrading|configuring-enhanced-monitoring|configuring-iam-database-auth|configuring-log-exports)
        ;;
      *) fail "RDS $db_identifier reported unexpected state $status." ;;
    esac
    if [[ "$status" != "$previous_status" ]]; then
      printf 'RDS %s is %s. Waiting for %s.\n' "$db_identifier" "$status" "$target"
      previous_status=$status
    fi
    sleep 30
  done
  fail "Timed out waiting for RDS $db_identifier to become $target (last state: $previous_status)."
}
