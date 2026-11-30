# MC-001 R8 candidate panel (inactive)

This package is an isolated candidate and is **not installed/enabled**. DSH has no unauthenticated localhost fake-data browser mode; a disposable profile still requires a service start and launch-token/cookie authentication (see docs/DSH_PANEL_OFFLINE_FEASIBILITY.md). It registers
owner-only candidate routes under `/api/mc-tools-candidate/...` and is default-off
(`enabled: true` required). It does not include live widget activation or install
instructions.

Optional `toolEnabled: true` registers the read-only Agent tool
`mc_panel_read_diagnostic` only when `allowedAgentIds` lists exact DSH
Agent/Session ids. It is hidden from every other agent; execute re-checks the
session principal and returns a static unavailable status without any
credential/network access when it does not match. It reads only the existing
panel grant and the two GET diagnostics, returns only the validated sidebar DTO
shapes, and never performs an action, returns the bearer token, grant metadata,
or backend origin. See `docs/DSH_PANEL_CANDIDATE_PACKAGE.md` in the repository.
