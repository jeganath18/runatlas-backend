# Atlas in Mumbai

This is a trusted staging configuration. Use cloud/.env, never the legacy cedar/.env. The standalone mode ignores Azure, GCP and Auto Scaling settings. No cloud resources are created by Atlas. The separate Terraform template is optional and costs money if applied.

## Budget

Assume Linux On-Demand, ap-south-1, 730 hours/month, standard CPU credits, one public IPv4 per running machine and one encrypted 16 GiB gp3 volume per provisioned machine. The ARM host keeps its Elastic IP. The x86 host must use an automatically assigned public IP that releases at stop. Stopped disks still cost money.

| Configuration | Monthly USD | Seven months USD |
| --- | ---: | ---: |
| ARM only | 13.29 | 93.00 |
| ARM and stopped x86 | 14.74 | 103.21 |
| ARM and 200 hours of x86 | 18.20 | 127.43 |
| Both always running | 27.37 | 191.61 |

Recheck [ARM rates](https://sparecores.com/server/aws/t4g.small), [x86 rates](https://skudex.io/compute/aws/t3a.small), [storage](https://aws-pricing.com/ap-south-1.html) and [public IPv4](https://aws.amazon.com/vpc/pricing/) before launch. Formula in USD is 730 × (0.0112 + 0.005) + 16 × 0.0912 × disk count + x86 hours × (0.0123 + 0.005). Excludes build infrastructure, registry, backups, Internet transfer, domain, DNS, taxes and any separate control server. No NAT gateway or managed load balancer is included.

Check the actual awarded credits, eligible services, account plan and expiration in Billing. A [Free account plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) may end after six months even with credits left. Set AWS Budgets alerts on gross monthly spend excluding credits at $20 and $25 and monitor remaining credit. Neither alerts nor the Atlas hourly rate check enforce a monthly cap. An active x86 app keeps that host running. An unreachable agent or stopped controller can also leave a billable VM running. Check EC2 directly after failures.

## Hosts

1. Start with one standalone T4g.small tagged AtlasRole=aws-arm64. For the last fallback prepare one T3a.small tagged AtlasRole=aws-amd64, enroll it and stop it when idle. Use the same Mumbai VPC and a public subnet with an Internet gateway. Use standard CPU credits, encrypted disks and IMDSv2. Keep private addresses stable. Set up private management access before launch.
2. Optional infrastructure template in standalone/aws takes public_subnet_id, security_group_id and arm64_ami. Specify amd64_ami only to create the second machine. Use reviewed Linux AMIs with management access prepared. Both instances start immediately when created. The template does not install software or enroll agents. No inbound public agent access. Permit 9443 to control and 9444 to agents only between their private addresses. Allow public 80/443 only on ARM via a separate edge security group if serving HTTPS. Keep ports 5001 and 9080 loopback-only.
3. For a low-cost private demo, ARM may host control, Caddy and the ARM agent under separate accounts. The Docker agent has host-level privileges. This shares a failure and trust boundary, so use only your own trusted repositories. Two GiB is tight. Watch memory and disk before redeploying. The scheduler restricts a host to one owner at a time. Before public multi-tenant use separate the controller, review isolation and budget for more capacity. Always use a separate isolated dual-platform BuildKit builder.
4. Follow [installation and credentials](SETUP.md#4-private-infrastructure-and-image-flow) and sections 5–6 for Docker, runsc, registry, certificates, agent services and HTTPS. Substitute standalone instance IDs for group members. Use separate control and agent certificates even if they share the ARM private IP. On ARM install a trusted static ARM64 build of qemu-x86_64 at /usr/bin/qemu-x86_64-static, root-owned and executable. Check its version and verify the binary with file. Atlas mounts only this binary read-only into emulated containers. No privileged binfmt installer or sandbox bypass is required.

## Controller settings

From cedar/cloud, use the existing mode-600 .env or copy .env.example once on a clean host. Leave IDs blank until machines exist.

- Keep ATLAS_MODE=aws-standalone and AWS_REGION=ap-south-1. Fill AWS_ARM64_INSTANCE_ID and optionally AWS_AMD64_INSTANCE_ID with the full i- identifiers. Leave ATLAS_ALLOW_SCALING=false.
- Prefer an AWS role or AWS_PROFILE. Leave key fields empty when using a role. Otherwise enter temporary AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN only on the controller. Require ec2:DescribeInstances in Mumbai. To manage x86 grant ec2:StartInstances and ec2:StopInstances only on the exact x86 instance ARN with ec2:ResourceTag/AtlasRole equal to aws-amd64. No create, terminate, tag editing or Auto Scaling permissions.
- Supply ATLAS_CONTROL_IP, ATLAS_CA, ATLAS_CERT, ATLAS_KEY, ATLAS_BUILDER, ATLAS_IMAGE_REPO, ATLAS_BASE_DOMAIN, ATLAS_TRUSTED_USERS and the staging GitHub OAuth pair as in SETUP.md. Configure .env.agent separately on each host. Never copy control secrets to the x86 agent.
- Run npm run doctor offline, then node cli.js inventory for a read-only EC2 check. Expect one running ARM instance and zero ready x86 instances while stopped. Set ATLAS_CLOUD_ENABLED=true only after preflight. Start the control and agent services. Enable ATLAS_MANAGE_X86=true and restart control only when ready for billable starts. With management off an x86 host must already be running for native fallback. The default 0.034 USD/hour ceiling covers both compute and IPv4 rates. A healthy empty x86 host stops after 15 idle minutes subject to reconciliation and cooldown.

## Acceptance test

Omit architecture in the deployment request. Test a native ARM web app, then an AMD64-only image with an absolute executable entrypoint, then an AMD64 app known to fail under QEMU. Confirm health and the actual host in each case. The default order is ARM build and health, AMD64 build with QEMU on ARM, then the same digest on native x86 after an acknowledged emulation failure. Explicit platform pins are respected. Unsupported scripts, subprocesses, memory pressure and sandbox syscall limitations can all prevent emulation. A failed AMD64 build has no image to run. A disconnected agent or capacity timeout fails the deployment without starting a second copy. Stop the test app and verify x86 reaches Stopped in EC2. Keep enrollment private until these checks pass.
