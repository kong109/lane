# 0004. Lane ships as a tagged release

Supersedes [decision 0003](0003-lane-ships-inside-the-plugin.md).

## Context

People run `lane` directly and other tools call its CLI and JavaScript functions. Both need to select a release and locate its files independently of the plugin's installation.

## Decision

`lane` lives in its own repository. Each release has its own tag. The installers download the tagged source archive and point `lane` at the selected release directory.

Tools depend on a tagged release. They use `lane --api-path` to locate that release's `scripts/api.mjs` and check its `apiVersion` before using the exported functions.

## Consequences

Users can update or roll back `lane` by selecting a tag. The release directory provides the CLI, the JavaScript API, and the version that `lane --version` reports.
