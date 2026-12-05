# AWS Deployment and HTTPS Demo

This guide brings up the IT 342 demo with email disabled during database
initialization, then enables the SES sandbox worker for the demo. Browsers
connect over HTTPS to the AWS-generated CloudFront hostname. The backend uses
`APP_ENV=production` and the exact HTTPS origin. AWS fixes the default
`*.cloudfront.net` viewer certificate to the `TLSv1` security policy. Accepting
that minimum is an exception for this academic demo. Use disposable accounts.
CloudFront to the ALB, ALB to Nginx, and Nginx to Express use private HTTP.
The checker also uses private HTTP on port 3002. The backend uses verified TLS
to RDS.
[AWS viewer certificate settings](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/DownloadDistValuesGeneral.html#DownloadDistValuesSecurityPolicy)

Run the commands from the project root in one Bash session. Install Terraform
1.6 or newer, AWS CLI v2, Docker Buildx with `linux/amd64` support, `jq`,
Python 3, OpenSSL, and curl. Sign in with your deployment AWS profile before
running the commands.

## Create the AWS Resources

```bash
set -euo pipefail
export AWS_PROFILE=njit-terraform AWS_REGION=us-east-1 AWS_PAGER=""
project=njit-course-checker

tf() {
  terraform -chdir=infrastructure/terraform "$@"
}

aws sts get-caller-identity
tf init
tf workspace show
```

Check the caller identity against your intended AWS account. For an existing
deployment, use its Terraform state and workspace. The runtime scripts expect
the `default` workspace.

The examples use the default project name. If you use a different prefix, set
`project_name` in the variable file and match it in the shell's `project`.
Create the ignored file `infrastructure/terraform/demo.tfvars` with the settings
below. Pick fresh tags for new builds and use them throughout the walkthrough.

```hcl
enable_runtime           = false
frontend_image_tag       = "frontend-demo-1"
db_initializer_image_tag = "db-init-demo-1"
backend_image_tag        = null
checker_image_tag        = null
checker_terms            = []
```

Review the proposed changes before approving the apply. Use this same pair of
commands for each change to the variable file below.

```bash
tf plan -var-file=demo.tfvars
tf apply -var-file=demo.tfvars
```

With runtime disabled, Terraform provisions the VPC and subnets, ECS cluster,
ECR repositories, project S3 bucket, Secrets Manager entries, and RDS. The RDS
subnet group spans two isolated DB subnets in separate AZs
(`10.0.21.0/24` and `10.0.22.0/24` with the default VPC CIDR). The private
MariaDB instance runs in one AZ and uses the VPC-local route.

## Build and Push the Images

Build all four images from the same reviewed source revision. Match the
frontend tag in `demo.tfvars` and use the Terraform output for the initializer
image. The immutable backend repository holds the backend, checker, and
initializer images under separate tags. The runtime scripts expect the `m3`
frontend tag from the HTTPS release and the `m3-email` backend tag for both
Express and the worker. Verify the actual release tags before using the
runtime scripts. Use an initializer tag built from Commit 4 or later for the
email migration and grants.

```bash
frontend_repo=$(tf output -raw frontend_repository_url)
backend_repo=$(tf output -raw backend_repository_url)
frontend_tag=frontend-demo-1
backend_tag=backend-demo-1
checker_tag=checker-demo-1
initializer_image=$(tf output -raw db_initializer_image)
registry=${frontend_repo%%/*}

aws ecr get-login-password | docker login --username AWS --password-stdin "$registry"

docker buildx build --platform linux/amd64 --push \
  --tag "$frontend_repo:$frontend_tag" --file frontend/Dockerfile frontend
docker buildx build --platform linux/amd64 --push \
  --tag "$backend_repo:$backend_tag" --file backend/Dockerfile backend
docker buildx build --platform linux/amd64 --push \
  --tag "$backend_repo:$checker_tag" --file Dockerfile .
docker buildx build --platform linux/amd64 --push \
  --tag "$initializer_image" --file infrastructure/db-initializer/Dockerfile .
```

Confirm that ECR reports the matching tag and a SHA-256 digest for each of the
four images before enabling runtime.

```bash
aws ecr describe-images --repository-name "${frontend_repo##*/}" \
  --image-ids "imageTag=$frontend_tag" \
  --query 'imageDetails[].[imageTags,imageDigest]' --output json
aws ecr describe-images --repository-name "${backend_repo##*/}" \
  --image-ids "imageTag=$backend_tag" "imageTag=$checker_tag" "imageTag=${initializer_image##*:}" \
  --query 'imageDetails[].[imageTags,imageDigest]' --output json
```

## Set the Secrets

RDS manages its master password. Terraform creates the application secret
entries. Write their values directly to Secrets Manager. Check for versions
first and run each corresponding write only for an empty entry. Keep existing
values on redeploy. Turn off shell tracing and AWS CLI debug output.

```bash
set +x
for name in db/app db/email-worker backend/session checker/ingestion-token; do
  printf '%s\n' "$project/$name"
  aws secretsmanager describe-secret --secret-id "$project/$name" \
    --query 'VersionIdsToStages' --output json
done
```

The app and worker credentials use JSON with usernames `njit_app` and
`njit_email_worker` and separate passwords. The session secret and ingestion
token are separate 64-character hex strings. The initializer's execution
role retrieves the RDS-managed master, app, and worker secrets. The
backend receives its app login and existing backend credentials. The worker
receives the worker login and uses the RDS hostname and CA bundle.

```bash
python3 -c 'import json, secrets; print(json.dumps({"username": "njit_app", "password": secrets.token_urlsafe(32)}))' |
  aws secretsmanager put-secret-value --secret-id "$project/db/app" \
    --secret-string file:///dev/stdin --query 'VersionId' --output text

python3 -c 'import json, secrets; print(json.dumps({"username": "njit_email_worker", "password": secrets.token_hex(32)}))' |
  aws secretsmanager put-secret-value --secret-id "$project/db/email-worker" \
    --secret-string file:///dev/stdin --query 'VersionId' --output text

openssl rand -hex 32 | tr -d '\n' |
  aws secretsmanager put-secret-value --secret-id "$project/backend/session" \
    --secret-string file:///dev/stdin --query 'VersionId' --output text

openssl rand -hex 32 | tr -d '\n' |
  aws secretsmanager put-secret-value --secret-id "$project/checker/ingestion-token" \
    --secret-string file:///dev/stdin --query 'VersionId' --output text
```

Ensure all database credentials have current secret versions before running
the initializer. Keep the app and worker credentials stable during the run.
Changing the session secret invalidates existing sessions. Redeploy both the
backend and checker after rotating the shared ingestion token because ECS
injects it at task startup.

## Initialize RDS

Get the RDS identifier and check its status. If it is stopped, run
`aws rds start-db-instance --db-instance-identifier "$db"` before the waiter.

```bash
db=$(tf output -raw rds_instance_identifier)
aws rds describe-db-instances --db-instance-identifier "$db" \
  --query 'DBInstances[0].DBInstanceStatus' --output text
```

```bash
aws rds wait db-instance-available --db-instance-identifier "$db"
```

Set `enable_runtime = true` in `demo.tfvars`, keep both backend and checker tags
`null` for initial deployment, and [plan and apply](#create-the-aws-resources).
This starts CloudFront, the internal ALB, the frontend service, and one NAT
gateway per application AZ. CloudFront can serve the frontend during
initialization.

Launch the standalone initializer in a private application subnet using the
backend security group. It reaches AWS services via NAT and RDS over TCP 3306
with verified TLS. The operator needs `ecs:RunTask`, `ecs:DescribeTasks`, and
`iam:PassRole` on the initializer execution role.

```bash
cluster=$(tf output -raw ecs_cluster_name)
definition=$(tf output -raw db_initializer_task_definition_arn)
subnet=$(tf output -json private_app_subnet_ids | jq -er '.[0]')
sg=$(tf output -raw backend_security_group_id)

launch=$(aws ecs run-task --cluster "$cluster" --task-definition "$definition" \
  --launch-type FARGATE --platform-version 1.4.0 --count 1 \
  --network-configuration "awsvpcConfiguration={subnets=[$subnet],securityGroups=[$sg],assignPublicIp=DISABLED}" \
  --output json)
task=$(jq -er 'if (.failures | length) > 0 then error(.failures | tostring) else .tasks[0].taskArn end' <<< "$launch")
aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
result=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" --output json)
jq '.tasks[0] | {stopCode, stoppedReason, containers: [.containers[] | {name, exitCode, reason}]}' <<< "$result"
jq -e 'any(.tasks[0].containers[]; .name == "db-initializer" and .exitCode == 0)' <<< "$result"
```

Require exit code `0` before enabling the backend. On failure, check the stopped
reason and `/ecs/<project_name>-db-initializer`. The initializer uses an advisory
lock and schema fingerprint. A matching retry preserves rows and passwords.
Review partial, unfamiliar, or drifted schemas before retrying.

## Upgrade an Existing RDS Database to Migration 06

1. Confirm the AWS account, region, Terraform workspace, and RDS identifier.
   Verify that the instance is available, private, encrypted, protected from
   deletion, and covered by backups. Record its MariaDB version, CA, and
   effective `require_secure_transport` setting.
2. Inspect the live schema over verified TLS. Check `SHOW CREATE DATABASE`,
   each `SHOW CREATE TABLE`, triggers, routines, events, the schema comment,
   and existing accounts and grants. Record row counts and representative
   user, course, section, and watchlist IDs and relationships. Keep
   credentials and password verifiers out of the change record.
3. Review the pending statements in [migration 06](../../database/migrations/06-email-outbox.sql)
   and the initializer task revision and grants. Milestone 2 already has
   `Users.email_verified`. An older schema or unexpected definition needs
   separate review. Obtain explicit approval, pause application and ingestion
   writes, repeat the data checks, and wait for a manual RDS snapshot to
   become available.
4. With the worker secret populated and writes paused, launch the approved
   one-shot initializer using the private task launch above. Add this ECS CLI
   argument to the launch for an upgrade.

   ```bash
   --overrides '{"containerOverrides":[{"name":"db-initializer","environment":[{"name":"DB_INIT_MODE","value":"migrate-06"}]}]}'
   ```

5. Require exit code zero. Verify the final schema and database comment,
   compare the recorded data checks, and verify both accounts' required
   permissions and TLS login. Confirm that the worker is denied unrelated
   reads, writes, and DDL before resuming application and ingestion writes.
6. Stop on a failure, timeout, or unexpected result. MariaDB DDL commits
   statement by statement. Inspect the current definitions and grants before
   retrying. The initializer skips compatible completed statements and
   updates the fingerprint only after validating the full target schema.
   Keep writes paused while reviewing an incompatible result. If recovery
   requires the snapshot, verify a separate restored instance before cutover.

## Start the Backend

For an existing database, complete the applicable schema and permission checks
before switching image tags. See the
[session and rollback notes](../../backend/README.md#authentication-and-watchlists)
before switching between versions with different session behavior.

Set `backend_image_tag` to the published backend tag, keep
`checker_image_tag = null` for a first deployment, and [plan and apply](#create-the-aws-resources).
Terraform sets `APP_ORIGIN` from the distribution's HTTPS URL and configures
the backend with the RDS DNS name and `DB_TLS_CA_FILE=/app/rds-ca.pem`.
CloudFront accepts HTTPS only and forwards viewer headers, cookies and query
strings with the managed `AllViewerAndCloudFrontHeaders-2022-06` policy.
The managed `CachingDisabled` policy prevents caching at the edge. The ALB
accepts port 80 from the AWS-managed VPC-origin security group and forwards
requests to Nginx in private subnets. Nginx accepts the viewer protocol and
the final CloudFront-appended IPv4 or IPv6 address only through the ALB,
overwrites forwarding headers and passes the canonical CloudFront hostname.
Express trusts the single Nginx hop. Nginx finds the backend through Cloud Map
at `backend.<project_name>.internal`, and only the frontend security group
reaches port 3000. Replacing the single backend task can briefly interrupt
the API, including while DNS updates.

```bash
url=$(tf output -raw frontend_url)
curl -fsS "$url/api/health"
```

Expect HTTP `200` with `{"status":"ok","database":"connected"}`. Open the exact
`frontend_url` in a browser, register with disposable credentials, log in,
reload to verify the session, and log out.

Check that requests through CloudFront return `404` for both mixed-case
checker routes and for a bearer header on an ordinary API route. Use the
fixture token below.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$url/Api/Internal/Sync/Targets"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$url/Api/Internal/Sync/Department"
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H 'Authorization: Bearer demo-fixture' "$url/api/health"
```

## Start the Checker

Set `backend_image_tag` to a release that supports `PRIVATE_CHECKER_PORT`,
`checker_image_tag` to the published checker tag, and `checker_terms` to one
or two distinct [Banner terms](../operations.md#banner-term-codes). After
deployment approval, [plan and apply](#create-the-aws-resources) the backend
and checker changes together. Terraform keeps port 3002 enabled on the backend
and directs the checker to `http://backend.<project_name>.internal:3002`.
The checker security group is the only source allowed on that port. The
shared bearer token and ingestion data travel in plaintext on this private
hop. See [Internal Department Synchronization](../../backend/README.md#internal-department-synchronization).

```bash
aws ecs describe-services --cluster "$cluster" \
  --services "$project-checker" \
  --query 'services[0].{desired:desiredCount,running:runningCount}' --output json
aws logs tail "/ecs/$project-checker" --since 1h
```

Verify one running task and a successful `synchronized N sections` entry after
a scheduled slot. With no watches, regular work runs at :00 and :30 New York
time. Once a sync returns sections, log in to the frontend and search the
synced term and department. Confirm the results include saved sections and
their last-seen times. Empty snapshots can succeed, so use a pair with
sections for this check. Repeat the health and CloudFront checks after the
backend rolls out.

The checker cursor is local to the ECS task. Replacements restart regular
rotation at `ACCT` and can delay later departments. Keep one checker producer
for the backend.

## Enable SES Sandbox Email

Complete these steps during the approved deployment window in `us-east-1`.
The default runtime file enables email alongside the backend. In the staged
walkthrough, keep `enable_email` at its default `false` through initialization
and set it to `true` when deploying the worker and email-enabled backend.

1. In the SES console in N. Virginia, open **Verified identities** and create
   an **Email address** identity for the existing sender and each demo recipient.
   Have the mailbox owners confirm the SES verification messages and check
   that each identity shows **Verified**. Use those verified recipient
   addresses for registration and notification tests. Keep the SES account
   in the sandbox. [SES identity verification](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html)
2. Use **SMTP settings → Create SMTP credentials** to create a dedicated IAM
   SMTP user in `us-east-1`. Give it only `ses:SendRawEmail` on
   `arn:aws:ses:us-east-1:<account-id>:identity/<verified-sender>` with a
   `StringEquals` condition on `ses:FromAddress` for that sender. Remove the
   broader sending group membership created by the console, if present.
   Store the generated SES SMTP username and password in the next step.
   [IAM SMTP credentials](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html)
   [SES IAM restrictions](https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html)
3. Provision the persistent secret entries through a separately reviewed
   baseline plan before using `start.sh`. For an idle deployment with runtime
   disabled, review that the plan creates only the intended missing secret
   entries. The runtime guard rejects changes to persistent resources. In
   Secrets Manager, add the JSON fields `from`, `username`, and `password` to
   the `AWSCURRENT` value of `$project/email/smtp`. Use the bare verified
   address and the regional SMTP credentials. Use the AWS-managed Secrets
   Manager key and enter these fields directly in the console. Write the
   shared token key as a plain 64-character hex string via stdin as shown
   below. Use `describe-secret` to check for a current version and keep any
   existing key. The worker database secret comes from [Set the Secrets](#set-the-secrets).
4. Complete the approved [RDS initialization or migration](#initialize-rds).
   Verify the email schema, TLS-only worker login and restricted grants
   before enabling either application task for email.
5. Confirm the approved backend release image includes the worker entry point
   and the SES pacing change. Deploy the worker and backend together by
   enabling `enable_email` in the walkthrough plan, or use the runtime start
   procedure once the persistent resources and credentials are in place.
6. Confirm ECS reports one healthy worker and CloudWatch shows
   `email_worker_started` and `email_smtp_ready`. At the current `frontend_url`,
   check `GET /api/ready` reports `status`, `database`, and `email` as `ready`.
7. Register with a verified demo recipient. Sign in, confirm course access
   is gated, follow the message link at the current CloudFront hostname, and
   confirm that course access opens after verification.
8. Enable Notify on a watched section and use an approved checker run that
   records an opening and then a closing. Confirm receipt of both messages and
   check that their dashboard links use the current CloudFront hostname.
9. In the approved test window, queue a job and replace the worker. Verify
   one healthy replacement and that a pending, unexpired job resumes from RDS.
   Check the job's status and attempts without exposing its payload.
10. Run the runtime shutdown procedure. Verify the worker and its discovery
    record are removed and RDS data and secret metadata remain. After restart,
    verify any still-eligible jobs resume and request new verification links
    if the CloudFront hostname changed.

Generate the token key only for an empty entry. Run this with shell tracing
off. ECS injects secret values at startup. After SMTP rotation, redeploy the
worker. Keep the token encryption key stable while verification jobs are
pending and coordinate backend and worker replacement if it changes.

```bash
set +x
openssl rand -hex 32 | tr -d '\n' |
  aws secretsmanager put-secret-value --secret-id "$project/email/token-key" \
    --secret-string file:///dev/stdin --query 'VersionId' --output text
```

The worker submits on `email-smtp.us-east-1.amazonaws.com:587` with required
STARTTLS and certificate verification. The sandbox allows one recipient per
second and up to 200 in a rolling 24-hour window for the account in this
region. The worker sends to one recipient at a time and waits at least one
second between attempts. Monitor the daily allowance in the SES dashboard.
Quota throttles use the existing retry schedule and jobs still expire after
their configured deadline. A green worker health check verifies SMTP
connectivity, TLS, and authentication. The registration test verifies actual
delivery to a sandbox recipient.
[SES quotas](https://docs.aws.amazon.com/ses/latest/dg/quotas.html)
[SES SMTP troubleshooting](https://docs.aws.amazon.com/ses/latest/dg/troubleshoot-smtp.html)

## Check Logs and ECS Exec

Read the service logs in CloudWatch. Use `frontend`, `backend`, `checker`,
`email-worker`, or `db-initializer` as the suffix.

```bash
aws logs tail "/ecs/$project-backend" --since 1h
```

The Terraform in `feature/ux-polish` enables ECS Exec on the backend and
gives that task an SSM task role. The older `feature/aws-infrastructure` tip
does not include it. For a backend task launched with Exec enabled, use AWS
CLI v2 with the Session Manager plugin and an identity allowed to run
`ecs:ListTasks` and `ecs:ExecuteCommand`.

```bash
backend_task=$(aws ecs list-tasks --cluster "$cluster" --service-name "$project-backend" \
  --desired-status RUNNING --query 'taskArns[0]' --output text)
aws ecs execute-command --cluster "$cluster" --task "$backend_task" \
  --container backend --interactive --command /bin/sh
```

## Stop the Demo

See [AWS Runtime Operations](../../infrastructure/terraform/README.md#stop)
to shut down the runtime and stop RDS. Use the manual steps there if you
started the walkthrough with `demo.tfvars` instead of the runtime scripts.

## Live AWS Acceptance Checklist

- [ ] Confirm the VPC origin and distribution are `Deployed`. Check that
  the ALB is internal in both private application subnets, its target is
  healthy, and its only ingress is TCP 80 from the managed VPC-origin group.
  Verify a direct HTTP request to the ALB fails from outside the VPC and from
  a VPC client without the CloudFront source group. Use short timeouts.
- [ ] Use the `frontend_url` output to verify the certificate and HTTPS. Run
  `curl -v "$url/"` and record the TLS protocol actually negotiated. Check
  that `http://${url#https://}/` is rejected. The viewer policy permits
  older TLS clients under the demo exception.
- [ ] Register and sign in with disposable accounts in separate browser
  profiles. Verify the `__Host-njit.sid` cookie is Secure, HttpOnly, and
  SameSite=Lax, with path `/` and no Domain. Reload a deep SPA route and verify
  the session remains isolated. Check `/api/auth/me` and watchlists with both
  accounts and without a cookie. Authenticated responses must be fresh and
  must never return a different user's data or a CloudFront cache hit.
- [ ] Check that wrong or absent `Origin` and CSRF headers reject writes.
  Compare the frontend access logs with known IPv4 and IPv6 viewer addresses.
  Verify viewer-supplied forwarding headers cannot change the scheme or the IP
  recorded in those logs.
  Search courses and add and remove a watch through the HTTPS URL.
- [ ] Repeat the ingestion-path and bearer-header denial checks above.
  Confirm a scheduled checker sync succeeds over Cloud Map on port 3002.
- [ ] Verify the idle plan removes the distribution and VPC origin, ECS
  services, ALB, NAT gateways and their public IPs. Follow the runtime
  shutdown checklist to confirm completion and database retention.

## Final Milestone

The final IT 342 configuration uses two frontend replicas, two backend
replicas, one checker, one email worker, and Multi-AZ RDS. Follow the
[separately approved RDS conversion procedure](../../infrastructure/terraform/README.md#convert-the-existing-rds-instance-to-multi-az)
before the final demo. Schedule the schema migration separately. Collect live
verification, notification, and availability evidence, and use
[ECS task replacement](../../infrastructure/terraform/README.md#demonstrate-task-replacement)
for the recovery demonstration.

See the [IT 342 architecture diagram](IT%20342%20Architecture%20Diagram.drawio).
