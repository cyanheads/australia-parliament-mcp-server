# australia-parliament-mcp-server - Directory Structure

Generated on: 2026-12-28 14:50:37

```text
australia-parliament-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── pack-mcpb.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── australia-parliament-guide/
│       └── SKILL.md
├── src/
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── get-division.tool.ts
│   │       │   ├── get-member.tool.ts
│   │       │   ├── get-sitting.tool.ts
│   │       │   ├── list-reference.tool.ts
│   │       │   ├── search-divisions.tool.ts
│   │       │   ├── search-members.tool.ts
│   │       │   └── search-speeches.tool.ts
│   │       ├── sitting-selector.ts
│   │       └── tool-fields.ts
│   ├── services/
│   │   ├── hansard/
│   │   │   ├── hansard-service.ts
│   │   │   ├── parse-sitting.ts
│   │   │   ├── render-speech.ts
│   │   │   ├── types.ts
│   │   │   ├── venue.ts
│   │   │   └── xml.ts
│   │   ├── members/
│   │   │   ├── daily-snapshot.ts
│   │   │   ├── handbook.ts
│   │   │   ├── historical-crosswalk.ts
│   │   │   ├── member-snapshot.ts
│   │   │   ├── member-types.ts
│   │   │   ├── members-service.ts
│   │   │   ├── open-australia.ts
│   │   │   ├── parliament-bounds.ts
│   │   │   └── postcodes.ts
│   │   ├── mirror/
│   │   │   ├── literal-index-worker.ts
│   │   │   ├── literal-index.ts
│   │   │   ├── member-activity.ts
│   │   │   ├── mirror-page-worker.ts
│   │   │   ├── mirror-page.ts
│   │   │   ├── mirror-read-process.ts
│   │   │   ├── mirror-reader.ts
│   │   │   ├── mirror-service.ts
│   │   │   ├── sitting-store.ts
│   │   │   ├── speech-query.ts
│   │   │   ├── speech-search-plan.ts
│   │   │   └── sync-sittings.ts
│   │   ├── canberra-date.ts
│   │   ├── mirror-lifecycle.ts
│   │   ├── proceedings.ts
│   │   └── source-http.ts
│   └── index.ts
├── tests/
│   ├── fixtures/
│   │   └── parliament-sources.ts
│   ├── hansard/
│   │   ├── fixtures.ts
│   │   ├── live-tools.test.ts
│   │   ├── parse-sitting.test.ts
│   │   └── source-errors.test.ts
│   ├── members/
│   │   ├── member-snapshot.test.ts
│   │   ├── member-source-joins.test.ts
│   │   ├── member-tools.test.ts
│   │   └── postcodes.test.ts
│   ├── mirror/
│   │   ├── archive-coverage.test.ts
│   │   ├── archive-names.test.ts
│   │   ├── archive-setup.ts
│   │   ├── browse-plan.test.ts
│   │   ├── division-votes.test.ts
│   │   ├── lifecycle-command.test.ts
│   │   ├── literal-index.test.ts
│   │   ├── mirror-lifecycle.test.ts
│   │   ├── mirror-read-process.test.ts
│   │   ├── search-contracts.test.ts
│   │   └── speech-search.test.ts
│   ├── packaging/
│   │   └── verify-mcpb.ts
│   └── services/
│       └── source-http.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
