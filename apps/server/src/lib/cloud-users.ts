export function cloudUsers(...groups: string[]) {
  return new Set(groups.flatMap((group) => group.split(',').map((id) => id.trim())).filter(Boolean))
}

// Storage grants never reach the job queue, machine control or hosting.
// Existing sandbox operators retain their access to workspace snapshots.
export function workspaceUsers(
  sandbox = process.env.SHADOW_SANDBOX_USERS ?? '',
  storage = process.env.SHADOW_WORKSPACE_USERS ?? '',
) {
  return cloudUsers(sandbox, storage)
}
