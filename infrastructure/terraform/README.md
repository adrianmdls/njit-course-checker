# AWS Runtime Operations

Use [AWS Deployment and HTTPS Demo](../../docs/cloud_infrastructure/aws-db-initialization.md)
for the first run. Set up the images, secrets, and RDS schema before using
the runtime scripts. The `m3` frontend and backend tags in `runtime.tfvars`
are for the reviewed HTTPS release. Confirm those images are available before
starting the runtime, and review the configured Banner terms.

Run the commands from the project root with Bash, AWS CLI v2, Terraform 1.6
or newer, and `jq`. The scripts use the authenticated `njit-terraform`
profile in `us-east-1`, the expected deployment account, and the `default`
Terraform workspace. Use the existing state. Run `terraform init` in this
directory for a new working copy. The profile needs deployment permissions
and access to describe, start, and stop RDS. On first use, the deployment
identity needs permission to create `AWSServiceRoleForCloudFrontVPCOrigin`.

## Start

```bash
./infrastructure/terraform/start.sh
```

Review the saved plan from `runtime.tfvars` and type `yes` to apply it.
The script starts RDS if needed and waits for it to become available. The
VPC origin and then the distribution each need time to reach `Deployed`.
Terraform looks up `CloudFront-VPCOrigins-Service-SG` in the project VPC after
deployment and permits TCP 80 from that group to the internal ALB. Use the
HTTPS frontend URL the script prints.

Changing the existing ALB scheme requires replacement if a public ALB is
still running. Expect downtime during replacement and CloudFront provisioning.
The runtime plan guard allows deletion of the two legacy public ingress rules
during migration.
[AWS VPC origin prerequisites](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)

## Stop

Export any CloudWatch logs you need before stopping. Terraform removes the
frontend, backend, and checker log groups along with the ECS services and
runtime task definitions, CloudFront distribution, VPC origin and its ALB
ingress rule, ALB and target group, backend service discovery, and both NAT
gateways, their default routes, and their Elastic IP allocations. Terraform
deletes the distribution before the VPC origin, and the VPC origin before
the ALB. CloudFront can take several minutes to disable and delete.

```bash
./infrastructure/terraform/stop.sh
```

Review the saved plan from `idle.tfvars` and type `yes` to apply it. The
script stops RDS after the runtime is down. The RDS instance and its storage
and backups, ECS cluster, two ECR repositories, project S3 bucket, three
application secrets, and RDS-managed master credential stay in place. The VPC,
subnets, route tables, internet gateway, base security groups, ECS task
execution role, and database initializer log group also remain.

Scaling the ECS services to zero stops task compute charges once the tasks
exit. NAT gateways and ALBs still accrue hourly charges, and AWS bills public
IPv4 addresses whether attached or idle. Apply the idle plan to remove the
ALB and NAT gateways and release the NAT Elastic IP allocations. RDS instance
hours continue until RDS stops.

Each start after idle creates a new `cloudfront.net` hostname. Share the new
URL and sign in again. The browser's previous host-only cookies stay scoped
to the retired hostname. Any outstanding verification links to it also stop
working. Keeping the distribution would require a replacement origin during
idle, so the runtime removes the distribution with the ALB.

If you used `demo.tfvars` in the walkthrough, set `enable_runtime = false`
there, then review and apply the plan with that file. Check that the plan
keeps RDS and the other persistent resources.

### Stop RDS manually

Once the application runtime is down, verify the account and workspace using
the commands in the shutdown checklist. If the database status is
`available`, the operator can stop it and wait for `stopped`.

```bash
db=$(terraform -chdir=infrastructure/terraform output -raw rds_instance_identifier)
aws rds stop-db-instance --db-instance-identifier "$db"
aws rds wait db-instance-stopped --db-instance-identifier "$db"
```

RDS restarts automatically after seven consecutive days stopped, and
instance charges resume.
[AWS RDS stop behavior](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_StopInstance.html)

### Operator shutdown checklist

From the repository root, confirm that STS returns the deployment account
(`010603499490`) and Terraform reports `default` before checking resources.

```bash
export AWS_PROFILE=njit-terraform AWS_REGION=us-east-1 AWS_PAGER=""
aws sts get-caller-identity --query Account --output text
terraform -chdir=infrastructure/terraform workspace show
```

- [ ] The project ECS cluster has zero running and pending tasks and zero
  active services. The service list is empty.
- [ ] CloudFront no longer lists the deployment's distribution or VPC origin.
- [ ] The project VPC has no Application Load Balancers or NAT gateways.
  A recently deleted NAT gateway can still appear briefly as `deleted`.
- [ ] The region's Elastic IP inventory contains no runtime allocations.
  Review the allocation IDs and tags, including any unassociated addresses.
- [ ] RDS is `stopped` when appropriate. Record the reported automatic
  restart timestamp after the stop completes.
- [ ] The database and required persistent resources are present in the idle
  plan, Terraform state, and AWS inventory. Confirm RDS deletion protection
  remains enabled.

```bash
tfdir=infrastructure/terraform
cluster=$(terraform -chdir="$tfdir" output -raw ecs_cluster_name)
vpc=$(terraform -chdir="$tfdir" output -raw vpc_id)
db=$(terraform -chdir="$tfdir" output -raw rds_instance_identifier)

aws ecs describe-clusters --clusters "$cluster" \
  --query '{Clusters:clusters[].{Status:status,Running:runningTasksCount,Pending:pendingTasksCount,Services:activeServicesCount},Failures:failures}'
aws ecs list-services --cluster "$cluster" --query serviceArns
aws cloudfront list-distributions --query 'DistributionList.Items[].[Id,DomainName,Comment]'
aws cloudfront list-vpc-origins --query 'VpcOriginList.Items[].[Id,Arn,Status]'
aws elbv2 describe-load-balancers \
  --query "LoadBalancers[?Type=='application' && VpcId=='$vpc'].LoadBalancerName"
aws ec2 describe-nat-gateways --filter "Name=vpc-id,Values=$vpc" \
  --query 'NatGateways[].{ID:NatGatewayId,State:State}'
aws ec2 describe-addresses \
  --query "Addresses[].{Allocation:AllocationId,Association:AssociationId,Name:Tags[?Key=='Name'].Value | [0],Project:Tags[?Key=='Project'].Value | [0]}"
aws rds describe-db-instances --db-instance-identifier "$db" \
  --query 'DBInstances[0].{Status:DBInstanceStatus,AutoRestart:AutomaticRestartTime,DeletionProtection:DeletionProtection}'
terraform -chdir="$tfdir" state list
```

## Billing alerts

AWS Budgets verified on December 4, 2026. Both budgets cover the account and
trigger when spend exceeds the listed threshold.

| Budget | Monthly amount | Actual alerts | Forecast alerts |
| --- | ---: | --- | --- |
| My Monthly Cost Budget | $5.00 | 85% ($4.25), 100% ($5.00) | 100% ($5.00) |
| My Zero-Spend Budget | $1.00 | $0.01 in actual spend | None |

The monthly cost budget uses unblended cost and excludes credits and refunds.
The zero-spend budget includes them. At verification, both reported $1.217
actual month-to-date and $4.933 forecast at month-end. All four alerts go to
the same configured billing email contact. Neither budget has configured
actions. Notifications can lag, and spending can exceed the budget.
[AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/bcm-lite-view-budget.html)

## Infrastructure cost estimates

At the December 4, 2026 review, the current Single-AZ RDS instance was
`stopping` and AWS had yet to report `AutomaticRestartTime`.

On-demand estimates for `us-east-1` in USD. The eight-hour demo includes a
prorated share of monthly storage and secret charges, which continue after
shutdown. A month is modeled as 730 hours.

| Scenario | Hourly | 8 hours | 730-hour month |
| --- | ---: | ---: | ---: |
| Current idle setup, Single-AZ RDS running | $0.0213 | $0.17 | $15.58 |
| Current idle setup, Single-AZ RDS stopped | $0.0053 | $0.04 | $3.90 |
| Milestone 3 HTTPS runtime | $0.1809 | $1.45 | $132.04 |

Current RDS compute is $0.016/hour for MariaDB `db.t4g.micro`. With RDS
stopped, 20 GB of gp3 storage ($2.30/month) and four retained secrets
($1.60/month) make up the $3.90 baseline. Add billable backups and snapshots,
ECR image storage (about $0.10/GB-month), S3 storage and requests, Secrets
Manager API requests, and retained logs. RDS compute resumes at restart.
[RDS pricing](https://aws.amazon.com/rds/mariadb/pricing/),
[ECR pricing](https://aws.amazon.com/ecr/pricing/),
[Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/)

The HTTPS runtime estimate includes one frontend, one backend and one checker
task at 0.25 vCPU and 0.5 GiB each ($0.0370/hour total), one internal ALB
($0.0225/hour), two zonal NAT gateways ($0.090/hour), their two public IPv4
addresses ($0.010/hour), and the Single-AZ RDS compute and retained charges.

CloudFront uses pay-as-you-go. AWS includes a monthly allowance of 1 TB of
internet data transfer out and 10 million HTTP(S) requests. Additional
CloudFront usage, ALB capacity units, NAT processing and transfer, Cloud Map
and its Route 53 hosted zone, logs, variable storage and requests, taxes,
discounts, and credits are outside the estimates.
[CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/),
[Fargate pricing](https://aws.amazon.com/fargate/pricing/),
[ALB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/),
[VPC pricing](https://aws.amazon.com/vpc/pricing/),
[Cloud Map pricing](https://aws.amazon.com/cloud-map/pricing/)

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
