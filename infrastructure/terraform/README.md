# AWS Runtime Operations

Use [AWS Deployment and HTTP Demo](../../docs/cloud_infrastructure/aws-db-initialization.md)
for the first run. Set up the images, secrets, and RDS schema before using
the runtime scripts. Check that `runtime.tfvars` has the intended image tags
and Banner terms.

Run the commands from the project root with Bash, AWS CLI v2, Terraform 1.6
or newer, and `jq`. The scripts use the authenticated `njit-terraform`
profile in `us-east-1`, the expected deployment account, and the `default`
Terraform workspace. Use the existing state. Run `terraform init` in this
directory for a new working copy. The profile needs deployment permissions
and access to describe, start, and stop RDS.

## Start

```bash
./infrastructure/terraform/start.sh
```

Review the saved plan from `runtime.tfvars` and type `yes` to apply it.
The script starts RDS if needed and waits for it to become available. Use
the frontend URL it prints. The ALB address can change between runs.

## Stop

Export any CloudWatch logs you need before stopping. Terraform removes the
runtime log groups along with the ECS services, ALB, and NAT gateways.

```bash
./infrastructure/terraform/stop.sh
```

Review the saved plan from `idle.tfvars` and type `yes` to apply it. The
script stops RDS after the runtime is down. The database, ECS cluster, ECR
repositories, S3 bucket, and application secrets stay in place.

If you used `demo.tfvars` in the walkthrough, set `enable_runtime = false`
there, then review and apply the plan with that file. Check that the plan
keeps RDS and the other persistent resources. Stop RDS after the apply if
it is still running. These commands use the same verified AWS profile and state as the walkthrough.

```bash
db=$(terraform -chdir=infrastructure/terraform output -raw rds_instance_identifier)
aws rds stop-db-instance --db-instance-identifier "$db"
aws rds wait db-instance-stopped --db-instance-identifier "$db"
```

RDS restarts automatically after seven consecutive days stopped. Storage,
backups, and other retained services can still cost money.
[AWS RDS stop behavior](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html)

## Retry an Operation

Run one infrastructure operation at a time. The scripts share
`.terraform/runtime-operation.lock`. If a stopped script leaves the empty
lock directory behind, confirm the operation ended before using `rmdir`.

The scripts reject plans that change persistent resources. Check the plan
and resolve unexpected changes before retrying. Each script waits up to 30
minutes for RDS. After a failed startup, RDS can still be running. If the
shutdown apply fails, RDS stays in its current state. Check the failure and
rerun the script to get a fresh plan.

## Remove the Deployment

Routine shutdown keeps RDS. For permanent teardown, first verify the account,
workspace, and state. Back up the database and check that you can restore it.
RDS has both deletion protection and Terraform `prevent_destroy`. Removing
it requires a deliberate change to both protections and an available final
snapshot identifier. Review the deletion plan and keep any needed snapshots,
logs, and stored artifacts.
