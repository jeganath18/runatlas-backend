# Atlas local API

This is a single-operator development server. Use controlled, non-sensitive samples only. The legacy githubService.js uses its own environment configuration and is separate from this server. Do not expose the API or router on a public interface.

## Quick start

Use Node 22 and Docker Desktop in the desktop-linux context. The existing Cedar Express dependency is sufficient. From cedar run

```sh
node local/server.js
```

The API listens on 127.0.0.1 port 5001. The HTTP router binds 127.0.0.1 port 80. It falls back to 8088 if access is denied or the port is busy. Set ATLAS_EDGE_PORT to override. Use one server per state directory. Local state, generated recipes and the login password live under .atlas with restricted permissions. Closing the server leaves deployed containers running. Stop samples through the API first.

## GitHub OAuth and the console

Register a standard OAuth App at https://github.com/settings/applications/new using these exact loopback addresses.

| Field | Value |
| --- | --- |
| Homepage URL | http://127.0.0.1:8080 |
| Authorization callback URL | http://127.0.0.1:5001/auth/github/callback |

Put GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on separate NAME=value lines in cedar/.env.local. Keep this ignored file private. The server reads it when starting each login and completing the callback. The local OAuth flow uses only the credentials in .env.local. Never put the secret in frontend code, chat or Postman.

Run npm run dev in launchpad-console and visit http://127.0.0.1:8080/login in a normal browser. Use this numeric loopback host exactly. Sign in for public access or explicitly choose private access. GitHub's OAuth App repo scope grants broad read/write permissions. Atlas performs only GET requests for repository access. Organization policies or SSO can still restrict listings. Sign out invalidates the Atlas session. Revoke the OAuth App through GitHub settings to remove its grant.

The login uses state, an HttpOnly flow cookie, PKCE and a one-time handoff. The browser stores its Atlas bearer token in sessionStorage. The API keeps the GitHub token only in memory. Sessions expire after one hour or on API restart. A GitHub account can see only its own imported projects. Password-only local fixtures are separate.

## Postman Desktop

1. Import Atlas.postman_collection.json and Atlas.postman_environment.json. Select Atlas local (private). Keep populated values local and never export them. Use the configuration check to confirm configured is true.
2. Open one of these links in a browser on this Mac and authorize GitHub access.
   - [Public repositories](http://127.0.0.1:5001/auth/github/start?client=postman)
   - [Include private repositories](http://127.0.0.1:5001/auth/github/start?client=postman&access=private)
3. Copy the single-use code into loginCode and send Exchange GitHub sign-in code within 90 seconds. Postman saves the Atlas session automatically. Neither the local password nor a GitHub token is needed.
4. List repositories. Set repository to owner/name, slug to a unique lowercase name and ref to a branch, tag or SHA. Blank ref selects the default branch.
5. Import the repository, then Deploy. Poll Check deployment and open the returned URL. History shows all runs. Stop removes the active runtime. A second deployment uses the pinned snapshot. Import with another slug for a newer commit.
6. Logout ends the Atlas session. Domain verification remains simulated.

Snapshots are saved under .atlas/imports. Archives are limited to 96 MiB compressed, 128 MiB extracted and 15,000 entries. Symlinks, submodules, LFS hydration and monorepo subdirectory selection are unsupported. Python 3 is required for extraction. Access to the repository is rechecked before deployment. Builds execute code with network access. Use only trusted projects. This loopback setup is for local accounts on this computer and is unsuitable for public hosting.

## Local sample alternative

Set the local password from .atlas/login and use Local samples only instead of GitHub OAuth and Create project instead of Import. Set source to hello, python, container, unhealthy, flask or spring. Use a new slug. Deploy and poll as above.

For custom projects point ATLAS_SOURCES at a dedicated parent directory before server startup. Only direct child folders with lowercase slug names can be selected. Never select a home folder or a credentials directory. The worker copies files into a temporary context, rejects symlinks and excludes common secrets. Review all files and .dockerignore yourself. Builds and workloads still have outbound network access and Docker Desktop is not a hostile-code sandbox.

## Supported conventions

- Existing Linux Dockerfile with EXPOSE or an explicit numeric port. Supply healthPath for APIs without a successful root route. The runtime forces an unprivileged UID, disables capabilities and omits host mounts. Images requiring writable privileged paths may fail.
- Node 22 with npm, package-lock.json for dependencies and a production start script. Static builds use dist, build or public and an unprivileged Nginx image. SSR apps need production scripts.
- Python 3.12 with pinned requirements.txt. Include gunicorn for Flask or Django and uvicorn for FastAPI or Starlette. Use app or main with an app object, or one Django wsgi.py module.
- Java 21 Maven package or Gradle bootJar with a single executable jar.
- Deployment JSON may include port, healthPath and architecture. The default is native. ATLAS_EMULATION=1 permits explicit amd64 requests on ARM64. There is no automatic cloud fallback. A successful image inspection confirms the built architecture, not universal portability.

## Tests

```sh
node --test local/*.test.js
python3 local/matrix.py
node local/smoke.js
node local/smoke.js flask spring
```

The matrix builds 20 disposable framework examples using Docker. Four client examples also require Google Chrome on macOS for headless rendering. Select a subset with python3 local/matrix.py React Flask. The runner checks for 7 GiB free before each case. Existing Docker caches are retained.

Smoke tests launch a temporary API, pull/build sample images as needed, and remove test containers, networks and state. Run tests sequentially so they do not compete for up to five local slots. A failed startup may require checking Docker Desktop or the selected ports.

## Limits

State uses an atomic JSON snapshot and an in-process serial queue with a forked build worker. There is no production tenant isolation, GitHub App installation flow, production DNS/TLS, billing, live log stream, secret injection or background crash recovery. Events expose stages and sanitized failure summaries. The loopback HTTP proxy checks container identity for every request and does not handle WebSocket upgrades. Metadata may show RUNNING after an external Docker stop until reconciled manually. Interrupted builds may need manual cleanup. Never use mock domain verification in production.
