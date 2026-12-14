# UMB Codegeist Forge context source

The Forge trigger implements the read-only acquisition side of the
[versioned transport](../docs/QA_FORGE_CONTEXT.md). It uses app-scoped Jira
permissions and a separate read-only Azure DevOps credential. It neither
publishes Jira results nor runs tests.

## Build and install on a sandbox

1. From the repository root run `npm ci`, `node forge/build.mjs`, and
   `npm ci --prefix forge`.
2. In `forge/`, copy `manifest.template.yml` to `manifest.yml` and register
   with the Forge CLI to assign the app ID. The actual manifest is ignored by
   Git. Install only on an authorized Jira site.
3. Set `UMB_FORGE_CONTEXT_BEARER` and `UMB_FORGE_ADO_READ_TOKEN` as encrypted
   Forge variables. Use a random connector-specific bearer and an Azure DevOps
   identity restricted to Work Items Read and Code Read in the listed project
   and repositories. Never reuse the QA reporting credential.
4. Set `UMB_FORGE_CONTEXT_POLICY` as an environment variable with the following
   JSON shape (all identifiers below are synthetic). The site must be the
   current installation. Use Azure DevOps project and repository UUIDs and the
   exact display name returned by `System.TeamProject`.

```json
{
  "connector_id": "forge-demo",
  "project_id": "umbrella",
  "environment_id": "qa",
  "jira_site": "https://demo-sandbox.atlassian.net",
  "jira_projects": ["DEMO"],
  "jira_acceptance_field": "customfield_12345",
  "ado_organization": "demo",
  "ado_project_id": "11111111-1111-1111-1111-111111111111",
  "ado_project_name": "Demo",
  "ado_repositories": ["22222222-2222-2222-2222-222222222222"]
}
```

5. Lint and deploy to that sandbox, then create an installation-scoped
   `umb-context` web-trigger URL as described by
   [Atlassian](https://developer.atlassian.com/platform/forge/cli-reference/webtrigger/).
   Configure the URL and corresponding bearer on the UMB server, not in client
   code. Forge deployment, trigger creation and live data were not needed for
   the synthetic integration tests.

Selected Jira issue and work item are read directly by ID. The producer never
follows arbitrary URLs from either source. It filters Azure DevOps PR artifact
IDs against the project and repository allowlist before fetching metadata and
only includes excerpts from verified immutable merge snapshots. Partial source
coverage is returned as warnings. Forge caches terminal receipts per installation
for 24 hours (bounded below 180 KiB of JSON); overlapping requests use a 35-second
lease. The UMB run continues to own its validated local receipt.
