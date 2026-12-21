**Start with [AWS Mumbai standalone setup](AWS.md).** The group-based instructions below are for the separate legacy mode.

# Atlas cloud setup and release checks

This is a staging integration for trusted operators. The local application and its Docker Desktop workloads still run independently. The cloud control plane deliberately requires a dedicated Linux host. Do not publish the Mac or expose the Docker daemon.

## What goes where

| Purpose | File | Who can read it |
| --- | --- | --- |
| Existing Mac OAuth login | cedar/.env.local | Your local account |
| Cloud control plane | cedar/cloud/.env | Control service account only |
| Example with no secrets | cedar/cloud/.env.example | Safe for version control |
| Per-node configuration | cedar/cloud/.env.agent | That agent only |
| Per-node template | cedar/cloud/.env.agent.example | Safe for version control |

**Do not use cedar/.env.** It belongs to a legacy service and was checked into Git. The old signing key, MongoDB password, webhook secret and Clerk secret need rotation if still valid. Never package the entire working directory, Git history, prior .atlas data, .env files or private keys into a VM image. Never give cloud credentials to repository builds or the frontend.

The new cloud/.env already exists locally, with both switches off and file mode 600. On a fresh dedicated host, from cedar/cloud, create the file once with `install -m 600 .env.example .env` only if absent. Do not overwrite a populated file. Use one NAME=value per line. Quote values containing spaces or #. Process environment values take precedence. Restart the cloud process after changes. Use absolute file paths on the machine actually running the service.

## 1. First checks with no accounts

Use Linux Node.js 22.20+ or a compatible newer LTS with node:sqlite. Install from both lockfiles on a clean host. From cedar run `npm ci --ignore-scripts`, then enter cloud and run `npm ci --ignore-scripts`. Do not run the legacy githubService.js.

From cedar/cloud:

```sh
npm test
npm run simulate
npm run doctor
```

The simulation uses fictional prices, fake cloud inventories and in-memory SQLite. Doctor checks local configuration and certificate/key consistency without printing secret values. Exit code 2 means a required staging field, pool or certificate check is incomplete. It cannot validate a secret. The only command below for checking real accounts is `node cli.js inventory`. This reads named pools with the SDKs and never requests a change. No pool name means that architecture/provider is skipped.

Start with a dedicated non-production account, subscription or project and a single small group. Set independent provider quotas, billing alerts, and a maximum size for each pool before enabling any writes. Storage, network, NAT, DNS, builders, registries and public IPs can incur charges with no running workloads.

## 2. Account and identity fields

Use short-lived or federated credentials when available. The service identity should only see dedicated Atlas groups. Provisioning templates requires a separate infrastructure operator. Production credentials must not be shared between nodes.

### AWS

1. Create a test account, choose a region with both desired instance families and create a private VPC subnet. Create a fixed-type Linux launch template per architecture. Require IMDSv2, encrypted volumes, no public IP and no inbound SSH from the Internet. Use ARM64 AMIs for Graviton and x86_64 AMIs for AMD64.
2. Create dedicated EC2 Auto Scaling groups from those templates. One VM must equal one unit of desired capacity. No mixed instances, weighted capacity or other scaling policies. Copy the group **names**, not ARNs.
3. Prefer an instance role on AWS or a federated role profile on the control host. For a local read-only check use an existing authenticated AWS profile. Set AWS_PROFILE to its name and leave all key fields blank. If using temporary credentials instead, leave AWS_PROFILE blank and set AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN together. Temporary credentials expire. Never use the root key.
4. Allow autoscaling:DescribeAutoScalingGroups for inventory. Only the scaling identity needs autoscaling:SetDesiredCapacity and autoscaling:TerminateInstanceInAutoScalingGroup. Restrict mutations to Atlas groups and tags. Check applicable resource-level restrictions in IAM.

```dotenv
AWS_REGION=us-east-1
AWS_PROFILE=atlas-staging
AWS_ARM64_POOL=atlas-arm64
AWS_AMD64_POOL=atlas-amd64
```

[SDK credential chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html) · [Auto Scaling groups](https://docs.aws.amazon.com/autoscaling/ec2/userguide/auto-scaling-groups.html)

### Azure

1. In Subscriptions copy the subscription ID. Create a dedicated resource group and private subnet. Register Microsoft.Compute, confirm quota and choose supported ARM64 and x64 Linux images for the region.
2. Create **Uniform** VM Scale Sets with one SKU per set, no public addresses and external autoscaling disabled. Set AZURE_RESOURCE_GROUP to the group name, AZURE_REGION to the Azure location identifier, and AZURE_ARM64_POOL / AZURE_AMD64_POOL to the corresponding scale-set names.
3. Prefer a managed identity or workload identity. The adapter uses DefaultAzureCredential. For a development service principal create an Entra app registration. Copy Directory (tenant) ID into AZURE_TENANT_ID and Application (client) ID into AZURE_CLIENT_ID. Generate a short-expiry client secret and place its **value**, not its ID, in AZURE_CLIENT_SECRET. Keep this file on the control host only. Leave all three blank for a system-assigned managed identity.
4. Assign Reader on the dedicated resource group for inventory. For scaling use a custom role limited to scale-set read/update, VM list/read and the delete-instances operation on the selected sets. Validate scope before enabling writes. Do not grant subscription Owner.

```dotenv
AZURE_SUBSCRIPTION_ID=your-subscription-uuid
AZURE_RESOURCE_GROUP=atlas-staging
AZURE_REGION=eastus
AZURE_ARM64_POOL=atlas-arm64
AZURE_AMD64_POOL=atlas-amd64
```

[Azure identity chain](https://learn.microsoft.com/en-us/azure/developer/javascript/sdk/authentication/credential-chains) · [VM Scale Sets](https://learn.microsoft.com/en-us/azure/virtual-machine-scale-sets/overview)

### Google Cloud

1. Create a billing-enabled staging project. Enable Compute Engine API and select a **zone** with the required VM quota. Create dedicated zonal managed instance groups using architecture-matched private Linux templates. Disable competing autoscalers.
2. Set GCP_PROJECT to the project ID, not its display name or project number. Set GCP_ZONE to the zone, not the region. Enter group names under GCP_ARM64_POOL and GCP_AMD64_POOL.
3. Use Application Default Credentials. On Google Cloud attach a minimally privileged service account and leave GOOGLE_APPLICATION_CREDENTIALS blank. Elsewhere use Workload Identity Federation and point GOOGLE_APPLICATION_CREDENTIALS at the absolute path of its external-account JSON configuration. Do not paste JSON into .env. For a workstation-only inventory check, an existing gcloud ADC login also works.
4. Start with Compute Viewer in the staging project. For mutation grant only managed group get/list/update permissions needed for resize and targeted instance deletion, plus required operation reads. Validate permissions with the actual templates and service accounts.

```dotenv
GCP_PROJECT=your-project-id
GCP_ZONE=us-central1-a
GCP_ARM64_POOL=atlas-arm64
GCP_AMD64_POOL=atlas-amd64
GOOGLE_APPLICATION_CREDENTIALS=/etc/atlas/gcp-external-account.json
```

[Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials) · [Managed instance groups](https://cloud.google.com/compute/docs/instance-groups)

## 3. Pools, prices and budgets

Each of the six prefixes AWS_ARM64, AWS_AMD64, AZURE_ARM64, AZURE_AMD64, GCP_ARM64 and GCP_AMD64 accepts these suffixes:

| Suffix | Fill in |
| --- | --- |
| _POOL | Exact group name. Leave empty to disable. |
| _USD_HOUR | Positive per-node hourly estimate for this SKU, region and currency. Supply a real quote. |
| _MIN | Minimum number of nodes Atlas retains, default 0 |
| _MAX | Upper bound Atlas may request, default 2, at most 100 |

Use different groups per architecture. AWS group limits must cover the configured range. A minimum protects scale-in and does not automatically launch nodes. ATLAS_IDLE_MINUTES defaults to 30 and cannot be below 10. ATLAS_BUDGET_USD_HOUR is a positive estimated hourly cap across configured pools. This is a capacity guard, **not a billing cap**. It excludes independent infrastructure, data transfer and pricing changes. Never rely on it as the sole cost control.

Optional Terraform starters live in pools/aws, pools/azure and pools/gcp. Each is independent. Supply your own network, hardened machine images or private launch templates, outbound registry connectivity, certificate enrollment and scoped identity first. Review inputs.example and copy it to terraform.tfvars in the chosen directory. Do not use the starters on groups that already exist. Use a locked encrypted remote state backend for shared operation. Run terraform init and terraform validate, then inspect terraform plan with your infrastructure operator. A reviewed apply is a separate billable action. Defaults create zero desired instances, ignore future desired count changes and block group destruction. External deletion of the resource block itself defeats prevent_destroy.

After configuring credentials and at least one pool with its price:

```sh
npm run doctor
node cli.js inventory
```

Check each expected pool, group size and membership against the cloud portal. No live changes should occur. If inventory fails, resolve the identity, account, region, group name or role before continuing.

## 4. Private infrastructure and image flow

- Use a dedicated Linux control host and a separate isolated BuildKit builder. Keep API port 5001 and edge origin 9080 on loopback. For staging, run the console on your workstation at http://127.0.0.1:8080 and forward 127.0.0.1:5001 to the dedicated control host over your private management tunnel. Stop the Mac's local API before reusing its port. No public control-plane listener is provided.
- Set ATLAS_CONTROL_IP to the control host's private IPv4 address. Use non-overlapping routed private subnets across clouds. Agents must reach TCP 9443 on the control host. The control host must reach TCP 9444 on each agent, preserving source IPs. Permit only these peers. No inbound public VM ports or exposed Docker socket. No NAT between agents and control.
- Set ATLAS_IMAGE_REPO to one dedicated lowercase OCI repository such as ghcr.io/your-org/atlas-images. Omit scheme, tag and digest. Configure Docker's credential helper under the control service identity with push access and each agent with pull-only access. Keep builder and registry credentials separate from customer code. Images are pushed under deployment IDs and pulled by sha256 digest.
- ATLAS_BUILDER is the name of an isolated Docker Buildx builder accessible to the control service. Check docker buildx inspect with this account and verify linux/arm64 and linux/amd64 builder support. Disable insecure entitlements. Do not build customer code on the control host. No workload receives cloud API credentials.
- Enter GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET for a separate staging OAuth App using the existing loopback callback http://127.0.0.1:5001/auth/github/callback. Set ATLAS_TRUSTED_USERS to a comma-separated list of numeric GitHub account IDs with no spaces. Unlisted users cannot issue control operations. Password sample login is disabled in cloud mode.
- Run one control process only. The cloud state database is cedar/cloud/private/cloud.sqlite using SQLite WAL. Protect and back up the database and source snapshots together. Sessions remain in memory. An interrupted build requires sign-in and retry. There is no automatic migration of Mac data.

## 5. Agent identity and installation

Use a dedicated private CA with short-lived certificates and automatic renewal. Never distribute the CA signing key. Each certificate must support both clientAuth and serverAuth. Provide absolute PEM file paths via ATLAS_CA, ATLAS_CERT and ATLAS_KEY. Require unique keys per host and secure permissions.

| Host | Certificate subject CN | Subject alternative names |
| --- | --- | --- |
| Controller | atlas-control | Private IP and the control DNS name used by agents |
| AWS node | aws-arm64~i-INSTANCE or aws-amd64~i-INSTANCE | Node private IPv4 |
| Azure node | azure-arm64~0 or azure-amd64~0 | Node private IPv4 |
| GCP node | gcp-arm64~VMNAME or gcp-amd64~VMNAME | Node private IPv4 |

Replace the suffix with the actual instance ID from the AWS group, Azure Uniform numeric instance ID, or GCP VM name. The controller checks CA trust, membership, architecture and source address. Provision a unique certificate via your infrastructure enrollment system on every new instance. **Never bake a common certificate into an image.** Automated enrollment depends on your CA and VM identity integration and is not included. Leave scaling off until a replacement node enrolls unattended.

Install Node, Docker Engine and the [gVisor runsc runtime](https://gvisor.dev/docs/user_guide/install/) on agent images. Verify Docker lists runsc. Cloud runs fail closed without it. Use the service directory /opt/atlas/cedar. Deploy reviewed code only. Copy .env.agent.example to .env.agent with mode 600 per node. Set ATLAS_NODE_IP to its private IP, ATLAS_CONTROL_URL to https://control.internal.example:9443 using your actual private DNS name, the certificate paths, the identical ATLAS_IMAGE_REPO, and ATLAS_DISK_PATH to an accessible directory on Docker's storage filesystem. Keep the agent free of control and GitHub credentials. Treat membership of the docker group as host administrator access.

Review the supplied systemd units, user names, binary paths, ownership and credential helper setup before installation. Precreate private and /var/lib/atlas-control/.docker for the control user. Do not run agents on personal machines. They use bounded CPU, RAM, PIDs, internal Docker networks, no capabilities, non-root users and no host mounts. Outbound application networking is deliberately restricted. External databases and APIs need a separate egress policy.

## 6. Routing, ownership and HTTPS

Choose an owned dedicated application subdomain for ATLAS_BASE_DOMAIN, e.g. apps.example.org. Configure edge.apps.example.org and *.apps.example.org to reach the public Caddy edge on the dedicated Linux host. Only public TCP 80 and 443 should reach Caddy. Reserve the edge hostname. Protect TLS storage and configure renewal monitoring. Use the included Caddyfile with Caddy 2 supporting on-demand TLS ask. Validate the config first. Caddy checks the loopback permission endpoint before obtaining a certificate. Never expose the permission endpoint publicly. Test ACME staging with a disposable hostname before production issuance.

Custom domains are available on the free plan. Create a domain under /projects/:slug/domains, publish the returned TXT challenge and a CNAME to the edge hostname. For an apex use ALIAS or ANAME to the edge. The initial verifier supports IPv4 only. Call POST /projects/:slug/domains/:id/verify after propagation. Only verified public IPs matching the edge are accepted. A successful check enables routing to a healthy deployment. The first HTTPS request triggers issuance. The displayed TLS state records observed HTTPS traffic, not an independent certificate audit. Verification repeats every four minutes and expires after ten minutes. Detach and verify ownership afresh when transferring. Local mock verification cannot authorize cloud routes.

[Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https) · [Docker multi-platform builders](https://docs.docker.com/build/building/multi-platform/)

## 7. Staged release gates

1. Keep ATLAS_ALLOW_SCALING=false. With infrastructure reviewed and one existing staging VM, set ATLAS_CLOUD_ENABLED=true on the Linux host only. Start node start.js and node agent.js on the respective hosts. Verify the enrolled node and mTLS handshake. Send authenticated GET /cloud/capacity to inspect ready nodes, free millicores, memory and estimated node price by pool. Totals include reserved tenant pools which may be unavailable to a different owner. Use staging data, no production secrets.
2. Test one cloud at a time with the other pools disabled. For AWS, Azure and GCP independently, verify a native ARM64 sample, an AMD64-only image, failed health checks, authenticated stop, redeploy, cleanup and loss of a node. Confirm no cross-owner placement and inspect actual bills.
3. Verify public TLS, unverified domain rejection, duplicate claims, DNS removal, certificate renewal and edge outage recovery. Test backup/restore and retry after restarting the controller. Reconcile any orphaned instances and images.
4. Test unattended VM boot and enrollment. Set a small hourly budget and a hard provider quota. Only then enable ATLAS_ALLOW_SCALING=true in staging. Wait for an unsatisfied job to request one VM. Verify five-minute scaling cooldown, rejection above budget, targeted removal of an empty VM after the idle period, and no deletion of occupied VMs. Disable scaling immediately on unexpected behavior. Turning it off stops future changes but does not stop ongoing charges.
5. Before public launch, complete tenant security review, certificate lifecycle automation, public control-plane authentication, signed image policy, egress isolation, resource quotas, centralized monitoring, disaster recovery and incident response. This implementation is a single-controller staging system. Do not advertise high availability or automatic cross-cloud failover.

## Architecture and upgrades

Automatic cloud builds try ARM64 first when configured. Explicit image constraints or an unavailable ARM platform can select AMD64. Known platform build errors allow a retry. General dependency errors, application failures and missing credentials do not. Scheduling searches compatible healthy nodes first and ranks by configured price and remaining capacity. A busy ARM pool queues work or requests ARM capacity. No automatic emulation occurs in the cloud.

Architecture alone does not make software secure or cheaper. Review framework advisories, upgrade on a branch, update native dependencies and lockfiles, and use Test an upgraded branch separately in the console. The original deployment stays available. Compare actual memory, latency and hourly rates before switching. Atlas does not edit the source repository or guarantee a specific cost saving.
