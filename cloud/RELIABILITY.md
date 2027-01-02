# RunAtlas reliability operations

## GitHub

OAuth with PKCE verifies the account. Use GitHub App asks for read:user and stores no GitHub user token. Install the app on a personal account and select the desired repositories first. The service checks the immutable owner and repository IDs. Listing uses metadata permission. Builds request contents and workflows write access and actions read access for one repository per job. Existing sign-ins also use installations when present. Accounts without an installation retain the original OAuth route. Webhook creation and legacy PR setup still need Continue with GitHub. Use a fresh session for revoked access or expired platform credentials. Browser cookies renew during use for up to 30 days with a seven-day idle limit. Same-account reconnects preserve existing unexpired MCP grants without extending their lifetime.

Configure the controller service with RUNATLAS_APP_ENABLED=true, GITHUB_APP_ID, GITHUB_APP_SLUG and GITHUB_APP_PRIVATE_KEY_PATH pointing outside public directories. The private key must be owned by atlas-control with mode 0600. Never include it in source control, logs, frontend assets or agent configuration. On disable, App-only users need to sign in again using the original OAuth flow.

## Health and recovery

The worker probes running jobs during heartbeats. Three consecutive failures trigger one restart, with a two-minute startup allowance and a ten-minute restart limit. A failed active release can return to its healthy retained predecessor within the rollback window if ownership and egress checks allow it. Failed deployments appear in the console. The public status endpoint at https://api.runatlas.tech/status reflects controller and worker health. It shares the production host and cannot detect its own complete outage.

## Recovery drill

The atlas-backup.timer unit runs cloud/backups.js daily. It retains seven verified SQLite snapshots in cloud/private/backups. These are local snapshots. Secure independent storage is needed for host loss. Back up the original cloud/private/login secret separately in an approved secret store. It is needed to read encrypted settings. Session cookies, source archives, external application databases, images and GitHub credentials are outside the database snapshot.

1. From cedar, run `node cloud/restore-drill.js /path/to/daily-snapshot.sqlite /path/to/staging` using an existing private staging directory. The command creates a fresh restore directory, checks SQLite integrity and the platform record structure, and prints the verified copy path and record counts. Remove the staging copy after rehearsal. Compare project, domain and deployment records with the expected recovery point.
2. Rehearse on a disposable host with no production GitHub or billing access. Recover the matching encryption secret separately. Check runtime variables without printing secrets. Reconcile stale job reservations against real workloads before enabling traffic.
3. For an approved production restore, stop writes and both services, snapshot current state and move the database together with its WAL and SHM sidecars to a protected rollback directory. Install the verified replacement as atlas-control with mode 0600. Never mix old sidecars with a restored database.
4. Start the controller and worker, verify API health, status, inventory, serving routes and domain ownership. Reconcile payments received after the recovery point before resuming purchases. Preserve the previous state until verified.

For a rolling code update on the single host, verify there are no builds, previews, retained rollbacks or stop requests. Check current job specifications and container identities before and after. A service restart can interrupt requests. The optional ATLAS_RESUME_FILE is a temporary, trusted, owner-only list of current scheduler run commands. Use the agent's --verify-resume check with that file before restarting. Remove the temporary setting immediately after activation. Never run two controllers on the same production database.

The Mac backup job checks the newest locally verified snapshot after every pull attempt, including failures. It requests a local notification once per UTC day if no snapshot exists or the newest snapshot date is more than 48 hours old, measured from midnight UTC. The check runs at login and on the existing three-hour schedule while the Mac is available. Inspect the job logs if macOS suppresses notifications.
