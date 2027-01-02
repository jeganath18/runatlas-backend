# Phase 3 operations

## Release safety

A hosted one-click deploy requires spare capacity for the candidate. Existing traffic stays on the current app during build, image pull, placement and startup. Before publishing, the controller makes three consecutive HTTP GET requests through the authenticated worker, one second apart. A successful response is HTTP 200–399 within five seconds. Use a cheap readiness endpoint that returns success only when the app can serve requests.

The controller switches the active deployment for both the app URL and verified custom domains. The previous version normally remains available for rollback for an hour. A failed state write restores the old route in memory. Retiring a displaced release waits up to 30 seconds for outstanding HTTP responses. This protects application releases on a healthy host. A single controller or EC2 host is still a failure domain. Explicit project deletion and stop operations are separate from rolling releases.

## Build cache

The generated one-click workflow exports BuildKit inline cache metadata to the existing GHCR image. On a subsequent build it imports the same service's active production digest for the matching architecture. The first build is cold. A deleted image or unavailable cache may require a rebuild. Base images are refreshed with --pull. Preview images cannot seed production builds unless explicitly promoted. Inline caching covers exported layers and does not persist mutable cache mounts or all intermediate stages. No extra package or registry credential is required.

## Notifications

The console bell shows the last 30 deployment outcomes across projects owned by the signed-in account. It refreshes every 15 seconds while visible. Select a notification to open its deployment page. Mark all read acknowledges only the displayed IDs. Notifications do not send email, external messages or desktop push alerts.

## Optional AWS worker scaling

Keep ATLAS_MANAGE_ARM_WORKERS=false and AWS_ARM64_WORKER_IDS empty for one fixed ARM host. No instances are created. Enabling additional capacity can incur compute, storage, address and network charges.

1. Prepare dedicated t4g.small workers in ap-south-1 with the same sandbox, Docker and network policy as the primary worker. Use stable private addresses. For each worker, set AtlasRole to aws-arm64-INSTANCE_ID, substituting the full EC2 instance ID including i-. Do not attach these workers to an Auto Scaling group.
2. Install the worker service with its own private key and CA-signed certificate. Its CN must be aws-arm64-INSTANCE_ID~INSTANCE_ID and its IP SAN must match the private worker address. Permit private controller-to-worker TCP 9444 and worker-to-controller TCP 9443. Check that the agent starts on boot. Do not copy the controller key to workers.
3. Grant the controller DescribeInstances and restrict StartInstances and StopInstances to the dedicated worker IDs. Exclude the primary. Add up to eight comma-separated IDs in AWS_ARM64_WORKER_IDS. Check the worker identities and heartbeat before enabling writes.
4. Set a positive ATLAS_BUDGET_USD_HOUR covering the primary plus allowed workers. It is a configured hourly estimate, not an AWS billing cap. Verify rates in cloud/standalone.js before enabling. Set ATLAS_IDLE_MINUTES (minimum 10, default 30). Enable ATLAS_MANAGE_ARM_WORKERS=true on the controller only and restart during a guarded release. Native x86 management remains a separate opt-in.
5. A waiting deployment can start a configured worker within budget. Placement waits up to 140 seconds in public mode. A five-minute scaling cooldown and active reservation checks prevent rapid changes and stopping occupied workers. If the worker boots too slowly, retry after its heartbeat. Disable management to freeze automatic start and stop operations. Do not remove a worker from configuration while it hosts apps.

Run node --test local/*.test.js cloud/*.test.js from cedar to exercise routing, cache generation, notification isolation and simulated AWS scaling.
