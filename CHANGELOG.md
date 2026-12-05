# Changelog

All notable changes to this project. Human-written summaries only, per
project policy.

## [Unreleased]

### Security

- Record text now rejects the invisible and bidirectional control characters
  (zero-width space, word joiner, the bidi overrides and isolates, and the byte
  order mark) that are used for hidden prompt injection and Trojan-Source style
  disguising, alongside the existing C0 control rejection. The zero-width
  joiner, non-joiner, and directional marks stay allowed for legitimate
  multilingual text. The instruction linter now normalizes content (NFKC and
  whitespace) before matching, so fullwidth and spacing tricks do not evade it.
- `cohort import` no longer trusts the document. A record the document shows
  as verified used to come in verified, with any verifier named, which let a
  hand-edited document promote a record or change the text under a verified
  id without the write gate. An import now brings records in quarantined with
  no verifier, leaves whatever the vault already has at a path, refuses a
  record whose id is not the hash of its text, and scans every record for
  secrets; a scanner that cannot run refuses the whole import.

### Added

- `cohort report`: a vault health view you can see. It writes a single
  self-contained HTML file (no server, no scripts, no network) with record
  coverage, contradictions among verified facts, overdue records, approval
  latency read from git, and who proposes versus who approves. Every value that
  comes from a record is escaped before it reaches the page.
- Phases 2 through 5 of the `cohort-mcp` server, built on the Phase 1 engine:
  - Phase 2, the trust and safety spine: trust tiers with human-only
    verification (`cohort verify`), verified-first loading, and an adversarial
    test suite.
  - Phase 3: session capture that turns session notes into classified draft
    records through the gate, and `cohort_search` across the vault.
  - Phase 4, the adoption bridge: `cohort bridge` generates AGENTS.md,
    CLAUDE.md, and Cursor rules from verified records, `cohort reabsorb` folds
    hand-edits to those files back in as gated proposals, and `cohort export`
    / `import` move a whole vault on a portable schema.
  - Phase 5, the moat: a committed, diffable git-native retrieval index
    (`cohort index`), token-budgeted verified-first retrieval, contradiction
    detection in the write gate, staleness and supersession with decay
    (`cohort supersede`), deterministic merge with conflict surfacing, and
    `cohort_why` provenance forensics read from git.
- Phase 1 of the `cohort-mcp` server: a local stdio MCP server, the
  client-neutral engine, with four tools: `cohort_load` (bounded, fenced
  context), `cohort_propose` (records through a server-enforced write gate),
  `cohort_status`, and `cohort_policy_get` (read-only). It includes the policy
  engine (`policy.yml`, fail-closed, server-established identity, hard
  never-classes), the record schema with content-addressed ids and provenance,
  the git transport (argv-only, DCO sign-off), the write gate (deny-check,
  secret and PII scan, instruction linter, decide, land), and `cohort init` for
  one-command Claude wiring. A new CI workflow builds, lints, tests, and audits
  the package. `vault-template/` now seeds `.cohort/policy.yml` and the
  `facts/`, `decisions/`, `threads/` record directories.
- Claude connector (`connectors/claude/SKILL.md`), mirroring the Kimi
  connector per the connector spec (TECHNICAL.md §6): same consent-first
  activation, bootstrap flow, LOAD/PROPOSE lifecycle, redaction gate, and
  hard limits. Claude-specific: `name`/`description` frontmatter as the
  Claude Code host parser reads it, the HTML-comment platform
  declaration, install paths `~/.claude/skills/cohort/` (user) and
  `.claude/skills/cohort/` (project) with the project-over-user shadowing
  rule noted, `/cohort` or plain-language invocation, tooling at
  `~/.claude/cohort`, and a consume-only note for Claude.ai web (no local
  disk or git).
- ZCode connector (`connectors/zcode/SKILL.md`), mirroring the Kimi
  connector per the connector spec (TECHNICAL.md §6): same consent-first
  activation, bootstrap flow, LOAD/PROPOSE lifecycle, redaction gate, and
  hard limits. ZCode-specific: `when_to_use` frontmatter as the host
  parser reads it, the HTML-comment platform declaration, install paths
  `~/.zcode/skills/cohort/` (user) and `.zcode/skills/cohort/` (workspace)
  with the host's shadowing rule noted, `/cohort` or plain-language
  invocation, and tooling at `~/.zcode/cohort`.
- The installer now installs every connector present at the pinned tag
  (default) or one connector named on the command line
  (`install.sh kimi|zcode|claude`), verifying each SKILL.md checksum; a
  release that predates a connector skips it with a notice unless it was
  named explicitly.

### Changed

- README, QUICKSTART, EXPLAINED, and LIMITATIONS document Claude and
  ZCode alongside Kimi: the client table, the how-you-start-it table,
  install steps, the developers path, daily use, and the connector-count
  limitation.
- The root README is refreshed: a new hero banner, a system-at-a-glance
  diagram, and an animated terminal demo that plays real `cohort` CLI output
  (`docs/hero.svg`, `docs/overview.svg`, `docs/demo.svg`); the engine's six
  tools and the CLI commands; a collapsible quickstart; and a roadmap that marks
  Phases 1 to 5 shipped and Phase 6 parked. The stale "Phase 1, in progress"
  framing is removed, and `docs/architecture.svg` is restyled to match the new
  visuals and made client-neutral.

### Deferred

- Phase 6 (enterprise) is intentionally out of the released product and `main`.
  The review and audit dashboard with single sign-on, along with multi-vault
  access, at-rest encryption, and retention and recovery, is parked on the
  `phase-6-control-plane` branch (tag `phase-6-wip`) and tracked by the reopened
  Phase 6 epic. `main` ships Phases 1 to 5 only, so the released package and
  source make the no-hosted-server, no-telemetry promise provably true. If the
  dashboard ships later it will be optional and run on your own infrastructure
  with its own privacy statement; the maintainers never receive your data.

### Fixed

- `scripts/package-skill.sh` checked an unset variable (`BAD_KEYS`) in the
  frontmatter allow-list gate instead of the count it had just computed
  (`FM_VIOLATIONS`). Under `set -eu` that aborted the packager for every
  connector. It now checks the computed count, so packaging succeeds for a
  conformant skill and still refuses one that carries a disallowed
  frontmatter key.

## [0.3.0] - 2026-10-05

The skill on main catches up with the shipped tag, and the release now
ships a downloadable skill zip alongside the installer.

### Added

- Bootstrap repo choice: the connector can create the repo, or attach to
  an empty repo the user created in the browser. A pasted link is
  validated before anything runs (github.com host, push access for the
  authenticated user, contents empty or template-only) and refused with
  a plain reason on any failure.
- `scripts/package-skill.sh <tool-dir> <version>`: zips a connector
  skill with `SKILL.md` at the archive root, for release assets.
- Invocation docs verified per product: a "How you start it" table in
  the README and QUICKSTART, `whenToUse` trigger phrases in the skill
  frontmatter, and install notes that match the real mechanics of Kimi
  Code CLI and Kimi Work desktop.

### Changed

- The skill's `description`, Rule 0, and install notes now match the
  real invocation mechanics: `/skill:cohort` or plain language in Kimi
  Code CLI; the `/` Skills menu or plain language in Kimi Work desktop
  (no `/skill:name` syntax there). `spec_version` is 0.3.0.

## [0.2.0] - 2026-10-02

Pre-release audit pass over every shipping surface, then the
plug-and-play pack: bootstrap setup, the pinned-tag installer, and the
two-path README.

### Added

- Email and phone patterns in the redaction ruleset, scoped to vault
  content paths, implementing the stricter-public promise of SECURITY.md
  section 3. Mandatory for public vaults.
- The example vault now ships its copy of `security/redaction-rules.toml`.
- `VAULT.md` manifest fields are pinned in the spec: `name`, and the
  optional `review_gated` boolean, which is the single documented signal
  that routes writebacks through pull requests.
- Writeback authorship is pinned as human-only: `author:` is the
  approving human, and no AI or tool names appear in vault frontmatter,
  vault content, or git history.
- The validator requires the pinned `VAULT.md` manifest keys `name:` and
  `members:` (TECHNICAL.md §4). Previously a vault missing them passed as
  valid.
- CI validates `vault-template/` against the schema, not only the example
  vault; the wizard copies the template into every new vault.
- Plug-and-play pack (ADR-0016): bootstrap mode in the Kimi connector
  (verbatim disclaimer gate, GitHub auth walkthrough with OAuth default
  and scoped-PAT fallback, repo creation, then the setup wizard driven
  as the tested spine), `install.sh` (pinned tag, annotated-tag and
  checksum verification, copies the skill to the user scope, runs
  nothing else), and a two-path README with a daily-use table.

### Fixed

- The pre-commit redaction hook scans staged content (`gitleaks protect
  --staged`). The previous `gitleaks git --pre-commit` scanned zero
  commits in a fresh vault and let every commit through.
- The setup wizard captures answers from REPLY instead of command
  substitution, so prompt text no longer leaks into the saved config
  values.
- The setup wizard initializes vaults on the `main` branch
  (`git init -b main`, with a fallback for git older than 2.28),
  matching what the docs already promised.
- The setup wizard accepts a freshly cloned empty repository: a
  directory containing only `.git` now counts as empty and receives the
  template copy.
- The visibility choice now also updates the `VAULT.md` body bullet, not
  just the frontmatter.
- The example and template manifests used `vault:` for the vault name;
  the pinned key is `name:`.
- The validator fails session files that are not named
  `YYYY-MM-DD-<author>.md` under `sessions/YYYY/MM/`.
- The validator and the wizard tolerate CRLF line endings in vault files;
  on shells that read bytes verbatim, a CRLF vault false-failed the
  frontmatter and visibility checks.
- Re-running the wizard no longer overwrites a vault's customized
  `security/redaction-rules.toml`; vault-local rules win.
- The pre-commit hook refuses when the vault lacks its own
  `security/redaction-rules.toml` instead of silently borrowing an
  adjacent checkout's rules.
- Connector spec: the missing `.cohort.local.toml` refusal (offer the
  setup choices) and the `.vaultignore` pre-staging check are stated
  explicitly.

### Changed

- Load now requires the vault to be its own git repository; a connector
  refuses to pull when the vault path resolves into a parent repo. The
  verification notes path-form normalization on Windows/MSYS.
- Connector install notes: when the project is the vault, the connector
  directory is excluded via `.git/info/exclude`, never the vault's own
  `.gitignore`.
- The provenance header is quoted verbatim and identically in
  TECHNICAL.md, SECURITY.md, and the reference connector.
- Session recall is pinned at the 5 most recent sessions, and the v1
  context budget is defined as that bounded set (a configurable token
  budget is post-v1 scope).
- CONTRIBUTING.md records the shell pitfalls found while dogfooding
  (`check-ignore --no-index`, `$0` path derivation, piped exit codes).
- SECURITY.md and LIMITATIONS.md name the prompt-injection control
  accurately: connector load-time refusal of crafted content, not a
  standalone scanner.
- TECHNICAL.md §6a covers the bootstrap flow alongside the three consent
  questions (ADR-0016); SECURITY.md §8 records the token-storage
  commitment.
- README: two paths (one-command install for everyone, manual path for
  developers); schema internals moved to `docs/`, linked.
- CI pins `actions/checkout` to a full-length commit SHA (SECURITY.md
  T6).

## [0.1.0] - 2026-09-28

First public release of the protocol and tooling.

- Vault schema v1: `VAULT.md` manifest, `memory/` (facts, decisions,
  pointers), append-only `sessions/`, optional human-managed `attachments/`,
  `.vaultignore`, `_archive/`.
- Consent-first client config: activation scope, writeback mode, and content
  types chosen at setup, stored in a gitignored local file. No
  autonomous-write mode exists.
- Kimi connector (`connectors/kimi/SKILL.md`): load at session start,
  human-approved writeback at session end, gitleaks redaction gate, fail
  closed on secrets, schema violations, and injection patterns.
- Setup wizard (`scripts/setup.sh`): vault init from template, visibility
  choice, consent questions, pre-commit redaction hook.
- Vault validator (`scripts/validate-vault.sh`) and CI workflow running the
  redaction scan and schema validation on every push and PR.
- Synthetic example vault (CC0) and blank vault template.
- Public spec: TECHNICAL.md, SECURITY.md, QUICKSTART.md, USE-CASES.md,
  LIMITATIONS.md.
