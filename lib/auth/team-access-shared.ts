/**
 * Role & permission definitions shared by server code and the browser (no
 * server imports here). Server logic lives in lib/auth/team-access.ts.
 */

export type TeamRole = "owner" | "admin" | "user";
export type MemberRole = Exclude<TeamRole, "owner">;

export const PERMISSION_KEYS = [
  "view_all_clients",
  "edit_all_clients",
  "delete_all_clients",
  "export_reports",
  "manage_team",
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export type Permissions = Record<PermissionKey, boolean>;

export const PERMISSION_LABELS: Record<PermissionKey, { label: string; description: string }> = {
  view_all_clients: {
    label: "See all team clients",
    description: "View every client, scenario and report in the workspace, plus the Team page.",
  },
  edit_all_clients: {
    label: "Edit team clients",
    description: "Change and duplicate teammates' clients, and reassign clients between advisors.",
  },
  delete_all_clients: {
    label: "Delete team clients",
    description: "Delete teammates' clients. Everyone can always delete their own.",
  },
  export_reports: {
    label: "Export reports",
    description: "Generate and download PDF reports.",
  },
  manage_team: {
    label: "Invite and remove Users",
    description: "Invite new Users and remove Users. Only the Owner can add Admins or change permissions.",
  },
};

export const ROLE_DEFAULTS: Record<MemberRole, Permissions> = {
  admin: {
    view_all_clients: true,
    edit_all_clients: true,
    delete_all_clients: true,
    export_reports: true,
    manage_team: true,
  },
  user: {
    view_all_clients: false,
    edit_all_clients: false,
    delete_all_clients: false,
    export_reports: true,
    manage_team: false,
  },
};

export const OWNER_PERMISSIONS: Permissions = {
  view_all_clients: true,
  edit_all_clients: true,
  delete_all_clients: true,
  export_reports: true,
  manage_team: true,
};

export function normalizeMemberRole(role: string | null | undefined): MemberRole {
  return role === "admin" ? "admin" : "user";
}

/** Role defaults overlaid with any stored per-person overrides. Edit and
 *  delete on teammates' clients imply seeing them. */
export function resolvePermissions(role: string | null | undefined, stored: unknown): Permissions {
  const base = { ...ROLE_DEFAULTS[normalizeMemberRole(role)] };
  if (stored && typeof stored === "object") {
    for (const key of PERMISSION_KEYS) {
      const v = (stored as Record<string, unknown>)[key];
      if (typeof v === "boolean") base[key] = v;
    }
  }
  if (!base.view_all_clients) {
    base.edit_all_clients = false;
    base.delete_all_clients = false;
  }
  return base;
}

/** Keep only valid boolean permission keys (for writes from the client). */
export function sanitizePermissions(input: unknown): Partial<Permissions> {
  const out: Partial<Permissions> = {};
  if (!input || typeof input !== "object") return out;
  for (const key of PERMISSION_KEYS) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v === "boolean") out[key] = v;
  }
  return out;
}
