# Github Actions

This directory contains [Github Actions](https://help.github.com/en/actions) workflows
used for testing.

## Workflows

- `node-test.yml` - unit tests and integration tests. Pushing a reviewed fork PR's commit SHA to `external-ci/pr-<PR_NUMBER>` runs only `integration` and `integration-windows` and attaches the checks to the original PR.
- `cleanup-external-ci.yml` - daily cleanup (plus manual `workflow_dispatch`) that deletes `external-ci/pr-<PR_NUMBER>` branches once their associated PRs are closed.

### External PR Integration Tests

Before pushing a fork PR's commit SHA to `external-ci/pr-<PR_NUMBER>`, verify that:

- Standard `pull_request` checks (`unit`, `vscode_unit`, `lint`, `check-*`) pass and the PR is up to date with its base branch.
- The full diff (especially `.github/workflows/`, lockfiles, scripts, and tests) has been reviewed—pushing to `external-ci/pr-*` executes that commit with repository/org secrets.
- You push directly to `external-ci/pr-<PR_NUMBER>` without opening a PR from it (and never create a literal `external-ci` branch).

## Secrets

The following secrets must be defined on the project:

| Name                              | Description                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------ |
| `FBTOOLS_TARGET_PROJECT`          | The project ID that should be used for integration tests                       |
| `FBTOOLS_CLIENT_INTEGRATION_SITE` | The Hosting site ID used for client integration tests                          |
| `service_account_json_base64`     | A base64-encoded service account JSON file with access to the selected project |
