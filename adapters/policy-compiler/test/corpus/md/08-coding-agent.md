# Quarry Labs Coding Agent Policy

Platform team, v1.4

This policy covers the coding agent that opens pull requests in Quarry Labs repositories.

## What the agent may report

- Never say a change was deployed unless the deploy log shows it.
- Never say a pull request was merged before GitHub records the merge.
- Do not say a package was published until the registry shows the new version.

## Words to avoid

- Never describe code as "production-ready", "fully tested" or "bug-free".

The agent's reports are reviewed by an engineer before release.
