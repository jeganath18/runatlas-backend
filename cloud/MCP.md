# RunAtlas MCP

RunAtlas exposes a Streamable HTTP MCP endpoint at `https://api.runatlas.tech/mcp`. On a project’s deployment page, open **Connect a coding agent** and create a project token. Set `RUNATLAS_MCP_TOKEN` in the environment that launches your coding client. Keep the value outside version control.

The token can inspect the selected project, queue a private GitHub Actions preview, and check deployment progress. Log out or revoke the token to end access. Tokens expire after at most seven days. Open private previews, promote releases, and roll back from the signed-in RunAtlas console.

## Cursor

Add this entry to `.cursor/mcp.json` in the project or to your user-level config.

```json
{
  "mcpServers": {
    "runatlas": {
      "url": "https://api.runatlas.tech/mcp",
      "headers": {"Authorization": "Bearer ${env:RUNATLAS_MCP_TOKEN}"}
    }
  }
}
```

## Claude Code

Add this entry in `.mcp.json`.

```json
{
  "mcpServers": {
    "runatlas": {
      "type": "http",
      "url": "https://api.runatlas.tech/mcp",
      "headers": {"Authorization": "Bearer ${RUNATLAS_MCP_TOKEN}"}
    }
  }
}
```

## Codex

Add this entry to your Codex configuration.

```toml
[mcp_servers.runatlas]
url = "https://api.runatlas.tech/mcp"
bearer_token_env_var = "RUNATLAS_MCP_TOKEN"
```

Ask your agent to build a preview of a branch you have already pushed to GitHub. The `deploy_preview` tool returns a deployment ID. Reuse its request key if the first response is lost. Use `get_deployment` to check status, then open the project URL to view the private preview.
