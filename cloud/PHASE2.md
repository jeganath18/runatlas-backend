# RunAtlas Phase 2

## Deploy a service from a monorepo

In **Repositories**, inspect the repo and choose a service folder. Review the detected framework, runtime, commands and suggested variable names. Supply values through app settings. Import each service separately to give it an independent URL, deployment history and environment.

Each selected folder is its own Docker build context. Keep its dependencies and lockfiles inside it. A service that relies on a parent workspace or a sibling library needs a root-level Dockerfile with the repository root selected. Inspection recognizes up to 250 candidate folders. Repository-wide safety checks still apply.

## Try a private preview

1. Install the GitHub App on a personally owned repository and deploy the app.
2. Under deployment **Settings**, enable automatic PR previews. Existing open PRs are skipped until updated.
3. Open a non-draft PR from your own branch in the same repo against the default branch. The controller checks the 100 most recently updated open PRs targeting that branch every 90 seconds while the app is live. Forks, other authors and reserved runatlas/ branches are excluded.
4. Check GitHub Actions and open **Get private link** from the deployment overview after the health check passes. Treat that link as a credential. Configure preview variables separately from production.
5. Close the PR to remove the automatic preview on a subsequent check. Promotion is always manual.

One preview can be active per app. Manual previews take precedence. A private preview uses spare worker capacity and expires after 30 minutes. If a check is delayed, verify the GitHub App installation, account limits and worker capacity.

## Read live metrics

Open a running deployment's overview. **Live resources** refreshes every five seconds while visible. CPU uses one core as 100%. Memory shows usage and limit. Network values are cumulative received and sent bytes for the container. The process count includes threads. Check the timestamp when a reading is delayed.
