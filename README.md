# Cedar · runatlas backend

**A deployment backend that turns a GitHub commit into a health-checked container served over HTTPS.** Cedar powers [runatlas](https://runatlas.tech/) on AWS ARM64 compute in Mumbai. [Launchpad](https://github.com/jeganath18/launchpad-console) is the React frontend.

[Live site](https://runatlas.tech/) · [Deployment guide](https://runatlas.tech/docs/) · [Live example](https://jeganath.runatlas.tech/) · [Local setup](LOCAL.md)

## Architecture at a glance

The repository owner's GitHub Actions workflow builds and publishes the image. Cedar verifies the published artifact and manages the running deployment.

```mermaid
flowchart LR
    UI["Launchpad"] -->|"GitHub sign-in, import, deploy"| API["Cedar API<br/>Express"]
    API <-->|"OAuth, repo metadata, build PR"| GH["GitHub repository"]
    GH -->|"Run merged workflow"| Actions["GitHub Actions"]
    Actions -->|"Publish commit-tagged image"| GHCR["GHCR"]
    API -->|"Resolve commit to digest"| GHCR
    API --> CP["Controller + scheduler"]
    CP --> DB[("SQLite<br/>jobs and reservations")]
    CP <-->|"mTLS: jobs and heartbeats"| Agent["Runtime agent<br/>AWS EC2 ARM64"]
    Agent -->|"Pull by digest"| GHCR
    Agent -->|"Run container and check HTTP"| App["Docker + gVisor"]
    Visitors["Public HTTPS traffic"] --> Edge["Caddy"]
    Edge --> Router["Cedar routing"]
    Router -->|"Route after health check"| App
```

## How a deployment works

| Stage | What Cedar does |
| --- | --- |
| **1. Authorize and import** | Completes GitHub OAuth with PKCE, checks repository access, and records the project's source revision. Private repository access is opt-in. |
| **2. Prepare a build** | Detects supported framework conventions or uses an existing Dockerfile. With workflow permission, opens a PR for the proposed Dockerfile and Actions workflow. |
| **3. Verify the artifact** | Resolves the commit's GHCR tag to an immutable digest and checks the image platform and revision. A private image can be pulled with a temporary `read:packages` token. |
| **4. Schedule and run** | Reserves runtime capacity and assigns the job to an authenticated agent. The agent starts the container with CPU and memory limits and checks its HTTP endpoint. |
| **5. Route and clean up** | Activates routing after readiness. Caddy serves HTTPS and verified custom domains. Stop and expiry clean up runtime resources, including unused local images. |

The default build is ARM64-first. The workflow can publish AMD64 if an ARM64 build fails. Runtime fallback depends on the configured node capacity and emulation support.

## Design choices

- **The repository owner controls the build.** The owner reviews the build PR and GitHub Actions publishes into their GHCR namespace.
- **Readiness gates traffic.** The routed deployment remains available while its replacement is checked. A failed redeploy leaves the previous healthy route in place.
- **Separate deployment and runtime state.** The Express API persists project state to an atomic JSON snapshot. The cloud scheduler uses SQLite for jobs and reservations, and agents reconcile workloads over mTLS.
- **Scoped cleanup and billing.** Trial and paid expirations drive cleanup. UPI renewal goes through administrator review.

The hosted setup currently uses a standalone AWS EC2 host. Azure and Google Cloud adapters and infrastructure templates are in the repo. Their presence does not mean either provider serves live traffic.

<details>
<summary>Screenshot · public deployment guide</summary>

![Live runatlas deployment guide showing image publishing, import, and domain setup](docs/screenshots/deployment-guide.png)

</details>

## Code map

| Path | Responsibility |
| --- | --- |
| [`local/server.js`](local/server.js) and [`local/oauth.js`](local/oauth.js) | HTTP API, browser login, project ownership, and lifecycle endpoints |
| [`local/plan.js`](local/plan.js) and [`local/workflow.js`](local/workflow.js) | Framework detection, Dockerfile planning, and build PRs |
| [`cloud/published.js`](cloud/published.js) | GHCR manifest, digest, and revision verification |
| [`cloud/control.js`](cloud/control.js) and [`cloud/scheduler.js`](cloud/scheduler.js) | Job orchestration, capacity, state, and routing |
| [`cloud/agent.js`](cloud/agent.js) and [`local/provider.js`](local/provider.js) | Agent reconciliation and Docker runtime operations |
| [`cloud/plans.js`](cloud/plans.js) | Trial, expiry, quotas, and payment review |

**Stack** · Node.js 22, Express, SQLite, Docker, gVisor, Caddy, GitHub Actions, GHCR, and AWS EC2.

## Run locally

Use Node.js 22, npm, Python 3, and Docker. The local API listens on `127.0.0.1:5001`.

```sh
npm ci
node local/server.js
```

Follow [LOCAL.md](LOCAL.md) for OAuth setup, Docker samples, and the included [Postman collection](Atlas.postman_collection.json). Run [Launchpad](https://github.com/jeganath18/launchpad-console) to use the browser console.

## Test and operate

```sh
node --test local/*.test.js
npm --prefix cloud ci
npm --prefix cloud test
```

Start with the [cloud setup guide](cloud/SETUP.md) and [Mumbai deployment notes](cloud/AWS.md) for infrastructure, certificates, and runtime configuration.
