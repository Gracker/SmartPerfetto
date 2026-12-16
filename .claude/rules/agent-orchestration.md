# Review and delegation

## Acceptance

The primary agent owns the integrated outcome, verification and authorized Git
or external actions. Check the actual diff and evidence against the requested
behavior. A worker report alone does not establish completion.

Material architecture, security, release, shared-state or public-contract changes
need independent read-only plan review. Security, release and high-risk combined
changes also need final review. Provide the goal, baseline, relevant diff or
proposal, constraints, checks and gaps. Request concrete findings with evidence
and impact. Resolve valid blockers and re-review affected changes. If review is
unavailable, record the gap and continue permitted checks without claiming approval.
Reviewer edits invalidate the verdict.

## Shared work

When delegation is authorized and useful, assign a distinct outcome, owned
paths, interfaces, constraints and acceptance evidence. Flag concurrent changes
and preserve others’ work. Serialize conflicting writes and checks unless
isolated, including shared generated files, services, caches and Git state.
Reconcile results against the live tree and [testing rules](testing.md).
Follow [Git rules](git.md). Publication and new user-visible chats require
explicit authorization.
