# AWS Runtime Operations

Use [AWS Deployment and HTTPS Demo](../../docs/cloud_infrastructure/aws-db-initialization.md)
for the first run. Set up the images, secrets, and RDS schema before using
the runtime scripts. `runtime.tfvars` uses `m3` for the HTTPS frontend and
`m3-email` for both the backend and worker. Confirm the release images are
available and review the Banner terms. Complete the
[SES sandbox prerequisites](../../docs/cloud_infrastructure/aws-db-initialization.md#enable-ses-sandbox-email)
before starting the email-enabled runtime.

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

The worker runs privately in the application subnets. It reaches RDS on
TCP 3306 with verified TLS and reaches AWS HTTPS endpoints and SES SMTP
submission on TCP 443 and 587 via NAT. Security groups allow these public
egress ports on IPv4 because the endpoint addresses can change. Only the
backend security group can reach `email-worker.<project_name>.internal:3001`
over Cloud Map. The checker retains its separate ingestion path.

The worker execution role can inject the SMTP secret, restricted worker DB
secret and token key. The backend execution role shares only the token key
with the worker. The initializer shares the worker DB secret and is the sole
ECS task definition that receives the RDS master credential. ECS injects
these values from Secrets Manager at startup.

Changing the existing ALB scheme requires replacement if a public ALB is
still running. Expect downtime during replacement and CloudFront provisioning.
The runtime plan guard allows deletion of the two legacy public ingress rules
during migration.
[AWS VPC origin prerequisites](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)

## Replica placement and task recovery

Frontend and backend each run two tasks with ECS Availability Zone
rebalancing across the two private application subnets. This gives each
application tier a replica in each Availability Zone at steady state. Rolling
deployments target 100% minimum healthy and permit up to 200% of desired
capacity. ECS checks the frontend through the ALB and the backend through its
container health check. The deployment circuit breaker rolls back failed
deployments when a completed deployment is available. The ECS service scheduler
launches replacements when tasks stop or become unhealthy.

The checker stays at one task to avoid overlapping Banner polling schedules.
The email worker stays at one task to preserve the single consumer and its
database advisory lock. Both services use stop-before-start deployments. The
backend shares the database session store, signing secret, verification token
encryption key and CloudFront origin across replicas. In-memory rate limits
apply independently to each backend task. Both backend replicas use the same
RDS endpoint.

Cloud Map uses the backend task health and publishes both healthy task IPs
under the existing private DNS name. Nginx refreshes cached answers after
10 seconds. The checker opens a fresh connection per call and resumes on a
later scheduled call after a transient connection failure. DNS propagation and
cached records can cause delays or brief request failures during replacement.

If the previous runtime is active, shut it down using the normal idle
procedure before the first start with this configuration. Enabling custom
health checks requires recreating the backend Cloud Map service.

## Demonstrate task replacement

1. Wait for both application services to stabilize. Use ECS service and task
   descriptions to record both healthy task ARNs, private IPs and Availability
   Zones for each service. Expect one task in each of `us-east-1a` and
   `us-east-1b`. Use ALB target health and Cloud Map instance health to match
   the frontend and backend IPs respectively. Check backend DNS from inside
   the VPC.
2. Sign in through CloudFront and continuously probe the page, `/api/health`
   and `/api/auth/me` with the signed-in browser session. Stop one frontend
   task in ECS. Record request results and timestamps, then verify that a
   replacement task appears, both ALB targets are healthy and AZ balance is
   restored.
3. With the same browser session, stop one backend task and continue the
   probes. Verify the same user stays signed in on successful responses.
   Record any errors, timeouts and recovery delays. Check for a new backend
   task ARN and wait for both healthy Cloud Map IPs, DNS convergence and AZ
   balance.
4. Confirm a scheduled checker sync succeeds over port 3002 after replacement.
   Use an SES sandbox-verified recipient to request a verification email and
   open the link. Trigger a controlled watched-seat notification and confirm
   receipt. Record the ECS replacement times and the first successful app,
   checker and email probes after the stops.

## Convert the existing RDS instance to Multi-AZ

Perform this persistent change in an approved maintenance window, separately
from the schema migration. Coordinate with other operators so that Terraform
and the runtime scripts run one operation at a time.

1. Verify the AWS account, `us-east-1` region, `default` Terraform workspace,
   and instance identifier using the [operator checklist](#operator-shutdown-checklist).
   Describe the instance and record its status, endpoint, primary AZ, subnet
   group, maintenance window, and pending modifications. Confirm the existing
   instance has two active database subnets in distinct AZs and resolve any
   unrelated pending DB changes before proceeding.
2. If RDS is stopped, start it in the approved window with
   `aws rds start-db-instance --db-instance-identifier "$db"` and wait with
   `aws rds wait db-instance-available --db-instance-identifier "$db"`.
   Confirm automated backup retention and the latest restorable time. Set
   `snapshot` to a unique pre-conversion snapshot identifier, then run
   `aws rds create-db-snapshot --db-instance-identifier "$db" --db-snapshot-identifier "$snapshot"`
   and `aws rds wait db-snapshot-available --db-snapshot-identifier "$snapshot"`.
3. Save a fresh, refreshed plan specifically for this persistent change.
   Run these commands from the repository root with the verified AWS profile.
   Keep the saved plan private because it can contain sensitive values.

   ```bash
   umask 077
   plan_dir=$(mktemp -d)
   plan_file="$plan_dir/rds-multi-az.tfplan"
   terraform -chdir=infrastructure/terraform plan -input=false -lock-timeout=60s \
     -var-file=idle.tfvars -target=aws_db_instance.database -out="$plan_file"
   terraform -chdir=infrastructure/terraform show "$plan_file"
   ```

4. Require one managed resource action, an in-place update of
   `aws_db_instance.database` from `multi_az = false` to `true` with deletion
   protection still enabled. Terraform reads the current primary AZ from
   RDS. Stop on any replacement, deletion, or extra change. The targeted
   plan includes the DB dependencies and scopes this one-time maintenance
   operation. Both protections stay enabled, and the normal start and stop
   scripts continue to reject persistent resource changes.
5. Obtain approval for the exact saved plan, recheck account and workspace,
   then apply it directly with
   `terraform -chdir=infrastructure/terraform apply -input=false -lock-timeout=60s "$plan_file"`.
   With the default `apply_immediately = false`, keep RDS running through
   the scheduled maintenance window. RDS can report `available` before a
   pending conversion begins. Monitor its events and pending modifications
   until the change finishes. The conversion can temporarily increase I/O
   latency and affect database performance.
   [AWS conversion procedure](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Migrating.html)
6. Confirm RDS is `available`, `MultiAZ` is `true`, the primary and
   secondary AZs are distinct, and the endpoint and deletion protection
   match the baseline. From the private network, use the RDS CA and hostname
   verification to connect over TLS with the app and worker credentials.
   Check representative existing data and the worker's expected grants
   without printing credentials. Review a fresh untargeted plan for the
   intended runtime or idle configuration and confirm RDS has no pending
   Terraform changes. Resolve other persistent prerequisites separately
   before using the normal runtime scripts. Remove the saved plan when the
   operation is complete.

### Database failover and recovery

RDS synchronously replicates writes to a standby in another AZ and manages
failover. Applications keep the same RDS DNS endpoint, which AWS updates to
point to the promoted primary. Existing connections can drop and in-flight
requests can fail. The standby serves failover only.
[AWS Multi-AZ DB instances](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZSingleStandby.html),
[AWS failover behavior](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZ.Failover.html)

The backend's mysql2 pool opens new TLS connections to the configured DNS
hostname as needed after failed connections are discarded. Subsequent
requests can recover once DNS and the new primary are reachable. In-flight
requests and transactions can fail and require callers to handle their
outcome. The backend readiness check validates database access and caches its
result for 10 seconds. ECS can replace an unhealthy worker, which reacquires
the database lock and resumes eligible outbox jobs.

Use ECS task replacement for the milestone recovery demonstration. For an
optional, separately approved RDS test, record the healthy baseline and
continuously probe a database-backed read and `/api/ready` during a quiet
window. On the verified Multi-AZ instance, use
`aws rds reboot-db-instance --db-instance-identifier "$db" --force-failover`.
Record interruptions and recovery time. Check RDS events and `available`
status, then confirm the primary AZ changed, the endpoint stayed the same,
and TLS, existing data, backend readiness, and worker processing recovered.

## Stop

Export any CloudWatch logs you need before stopping. Terraform removes the
frontend, backend, checker, and email worker log groups along with the ECS
services and runtime task definitions, CloudFront distribution, VPC origin
and its ALB ingress rule, ALB and target group, backend and worker service
discovery, and both NAT gateways, their routes and Elastic IPs. Terraform
deletes the distribution before the VPC origin, and the VPC origin before
the ALB. CloudFront can take several minutes to disable and delete.

```bash
./infrastructure/terraform/stop.sh
```

Review the saved plan from `idle.tfvars` and type `yes` to apply it. The
script stops RDS after the runtime is down. The RDS instance and its storage
and backups, ECS cluster, two ECR repositories, project S3 bucket, six
application secrets, and RDS-managed master credential stay in place. The VPC,
subnets, route tables, internet gateway, base security groups, ECS task
execution role, and database initializer log group also remain.

ECS budgets up to 75 seconds for the worker to stop, including the app's
60-second shutdown deadline. The service replaces one worker at a time and
the RDS advisory lock guards against concurrent sends. The outbox and retry
times stay in RDS across replacements and idle shutdowns. On restart the
worker resumes eligible, unexpired jobs. An interruption between SMTP
acceptance and the database update can cause delivery to repeat.

Scaling the ECS services to zero stops task compute charges once the tasks
exit. NAT gateways and ALBs still accrue hourly charges, and AWS bills public
IPv4 addresses whether attached or idle. Apply the idle plan to remove the
ALB and NAT gateways and release the NAT Elastic IP allocations. RDS instance
hours continue until RDS stops.

Each start after idle creates a new `cloudfront.net` hostname. Share the new
URL and sign in again. The browser's previous host-only cookies stay scoped
to the retired hostname. Request a fresh link for any email already sent
with that hostname. Jobs that send after restart build links with the new
hostname.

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
  plan, Terraform state, and AWS inventory. Confirm RDS Multi-AZ and deletion
  protection remain enabled.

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
  --query 'DBInstances[0].{Status:DBInstanceStatus,AutoRestart:AutomaticRestartTime,MultiAZ:MultiAZ,DeletionProtection:DeletionProtection}'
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

On-demand estimates for `us-east-1` in USD. The eight-hour demo includes a
prorated share of monthly storage and secret charges, which continue after
shutdown. A month is modeled as 730 hours.

| Scenario | Hourly | 8 hours | 730-hour month |
| --- | ---: | ---: | ---: |
| Commit 5 idle, Single-AZ RDS running | $0.0230 | $0.18 | $16.78 |
| Commit 5 idle, Single-AZ RDS stopped | $0.0070 | $0.06 | $5.10 |
| Commit 5 runtime, four tasks and Single-AZ RDS | $0.1949 | $1.56 | $142.25 |
| Commit 6 runtime, six tasks and Single-AZ RDS | $0.2195 | $1.76 | $160.27 |
| Final runtime, six tasks and Multi-AZ RDS | $0.2387 | $1.91 | $174.25 |
| Idle, Multi-AZ RDS running | $0.0421 | $0.34 | $30.76 |
| Idle, Multi-AZ RDS stopped | $0.0101 | $0.08 | $7.40 |

The $7.40 Multi-AZ stopped baseline exceeds the existing $5.00 monthly budget
by $2.40. One eight-hour demo with RDS stopped for the rest of the modeled
month brings the estimate to $9.23 before usage charges and any automatic
restart. For intermittent demos, use a $15 monthly budget with a $12 actual
spend alert and a $15 forecast alert. Continuous runtime needs a separate
budget decision.

MariaDB `db.t4g.micro` compute is $0.016/hour Single-AZ and $0.032/hour
Multi-AZ. The 20 GiB gp3 allocation costs $2.30/month Single-AZ and
$4.60/month Multi-AZ. Seven retained secrets, including the RDS-managed
master, cost $2.80/month. Stopping RDS pauses instance compute charges.
Storage and any billable backups and snapshots continue to accrue charges.
Other charges include
ECR image storage (about $0.10/GB-month), S3 storage and requests, Secrets
Manager API requests, and retained logs. RDS automatically restarts after
seven consecutive days stopped, and compute charges resume.
[RDS regional price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-1/index.json),
[ECR pricing](https://aws.amazon.com/ecr/pricing/),
[Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/)

Each task uses 0.25 vCPU and 0.5 GiB. Compute is $0.0494/hour for the
frontend, backend, checker, and worker, and $0.0741/hour with a second
frontend and backend. Both estimates use one internal ALB ($0.0225/hour),
two zonal NAT gateways ($0.090/hour), and two public IPv4 addresses
($0.010/hour), plus RDS and secret costs. SES adds usage charges starting
at $0.10 per 1,000 outbound messages before free-tier allowances.
[Fargate pricing](https://aws.amazon.com/fargate/pricing/),
[ALB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/),
[VPC pricing](https://aws.amazon.com/vpc/pricing/),
[SES pricing](https://aws.amazon.com/ses/pricing/)

CloudFront uses pay-as-you-go. AWS includes a monthly allowance of 1 TB of
internet data transfer out and 10 million HTTP(S) requests. Additional
CloudFront usage, ALB capacity units, NAT processing and transfer, Cloud Map
and its Route 53 hosted zone, logs, variable storage and requests, taxes,
discounts, and credits are outside the estimates.
[CloudFront pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/),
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
