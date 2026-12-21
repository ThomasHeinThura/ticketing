# TaskDesk: current direction

**21 December 2026:** P0–P6 are complete, and `v2.0.0-rc.1` through `v2.0.0-rc.5` are published pre-releases. Signed `4659eae46` is the verified 16 Dec baseline on Technexus UAT and Production. `main` is at `983a788b3` (the post-`4659eae46` release train merged through `#1524`; docs PR `#1514` and Dependabot PRs `#1519`–`#1523` remain open). Signed `983a788b3` (digest `sha256:5726171b5bb63278eadc6700d177a372f82d0923dc0c8d17b3b63c7e1cbb699d`) is verified on Local SIT 1 (`101/101` smoke, `11/11` journeys, `133/133` permissions, `4,656` clean sweep cells, `9/9` targeted browser checks, read-only `k6` laptop baseline). Technexus UAT and Production remain held pending Thomas's separate explicit approvals (and explicit timing approval if deploying to UAT before Dependabot triage and GA prep finish). Start with [AGENTS.md](../AGENTS.md), [handover](handover.md), [roadmap](roadmap.md) and [status](status.md).

| Read | Purpose |
| --- | --- |
| [User and admin guides](index.md) | Setup, administration, SSO, storage, agent, portal and MCP client guides |
| [Feature catalogue](features.md) | Whole-product features, subfeatures and Kaneo placement |
| [Handover](handover.md) | Current state, environments and first steps for the next agent |
| [Roadmap](roadmap.md) | Ordered backlog (L-01…), delivered phases and proposed P8/P9 groups |
| [Original alignment](alignment.md) | Source mapping, preserved decisions and scope questions |
| [Agent coordination](agent-work.md) | Bounded assignments, file/runtime ownership and handoffs |
| [Requirements](requirements.md) | Preserved scope and exact original requirement references |
| [Audit](audit.md) | Source findings, gaps and limits of the evidence |
| [Testing](testing.md) | Per-PR, per-release and scheduled whole-product testing |
| [Integration contracts](contracts.md) | Distilled semantics for current code integration |
| [Screen coverage](screens.md) | Maintained route coverage; no acceptance inferred |
| [Status](status.md) | What changed, what was verified and what remains blocked |

The workflow is in [AGENTS.md](../AGENTS.md). No separate lifecycle document.

## Maintained contracts and archive

Active checker inputs now live in [technical](technical/ci-gates.md): [configuration](technical/configuration.md), [permissions](technical/permissions.md), [features](technical/features.md), [schema](technical/data-model.md), [jobs](technical/background-jobs.md), [events](technical/events.md), [UI boundaries](technical/ui-boundaries.md) and [workspace boundaries](technical/workspace-boundaries.md). Readers and fail-closed tests move together. The [foundation details](technical/foundation-details.md) preserve the non-table constraints alongside those registries. The full retained clauses are in [architecture/experience](technical/architecture-and-experience.md), [safety/runtime](technical/safety-and-runtime.md), [import/cutover](technical/import-and-cutover.md), [operations/distribution](technical/operations-and-distribution.md), [design/decisions](technical/design-and-decisions.md), [retained constraints](technical/retained-constraints.md) and the phase feature references linked from requirements. These contracts describe required behavior; they do not prove implementation or acceptance.

Thomas chose to keep `archive/` ignored on 22 October. The original files remain unchanged on this laptop as historical provenance; a fresh checkout must not need them to run checks or understand retained requirements. All numbered rules and their feature, safety, event and import clauses now link to maintained references in [requirements](requirements.md). All 72 indexed source contracts now have maintained destinations. Linked design, migration, licensing and owner-decision clauses also resolve to maintained references. Combined link and reader checks run without the archive; source names and lines remain provenance, not active instructions. Semantic curation is not an implementation or acceptance claim.

Historical guidance and acceptance claims are inactive. Git-history comparisons may still read prior committed contracts to detect protection shrinkage; that is not a filesystem dependency on the ignored archive. Existing remote branch protection remains in place. PR descriptions require an outcome and actual checks. Thomas's acceptance remains separate from AI review.

Legal notices, release history and product help retain operational copies where required. They are not agent instructions.
