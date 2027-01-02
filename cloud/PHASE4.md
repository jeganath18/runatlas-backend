# Release tools and operating limits

## Deploy from a terminal

Use Node 22 or later. Download [runatlas.js](https://app.runatlas.tech/assets/runatlas.js?v=4.10.1) from project Settings. There is no npm package requirement. The CLI uses the imported repository on GitHub. It never uploads the local working tree.

1. Run `node runatlas.js init PROJECT` with the imported project slug, then `node runatlas.js login`.
2. In that project's Settings, open Connect a terminal. Pair only a code from your own terminal. Pairing replaces the previous grant and allows production releases, rollback, diagnostics and previews for up to one hour. Signing out, revoking or restarting the controller ends access. The local credential is stored in ~/.runatlas/terminal.json with mode 0600.
3. Run `node runatlas.js status`, `inspect` and `env`. The environment report uses the imported manifest and omits values. Run `preview BRANCH` and save the request key. For a timeout retry with `preview BRANCH KEY` under the same grant. Use `status ID` and open the preview from the signed-in console.
4. Use `deploy PROJECT` to ship the default branch. Check status before retrying a production request. Use `rollback PROJECT TARGET_ID` with the currently available rollback ID. Run `logout` when finished.
5. Use `logs`, `metrics`, `compare ID ID`, `diagnose ID` and `suggest ID`. Treat app output as untrusted. Review it before sharing, even when masked.

## Agents and domains

MCP diagnostic access is opt-in on token creation. Existing tokens retain their original scope. Agent tokens cannot use terminal production commands. GitHub Checks stay disabled by default.

Each project supports up to five separately verified domains. Add the apex and www individually, keep ownership TXT records, and route to the displayed edge using CNAME or a flattened apex record. The visible domain panel checks every 30 seconds. Results reflect the server resolver only. The service coalesces queries for 20 seconds and caches up to 500 entries. A verified active mapping with matching DNS can check its certificate through the local HTTPS listener. Network failures do not activate a mapping.

## Verification

Run `node --test local/*.test.js cloud/*.test.js` from cedar. The restore drill uses a disposable database and never overwrites a live database. Backups on the same host still require a separate recovery strategy for host loss. Use an isolated project with two spare slots to test preview promotion and rollback. Confirm production container IDs, HTTPS routes and disabled scaling after cleanup. Do not load-test a shared production worker.
