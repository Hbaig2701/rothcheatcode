"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Loader2,
  UserPlus,
  Trash2,
  Copy,
  CheckCircle,
  Lock,
  ChevronDown,
  ChevronRight,
  Crown,
} from "lucide-react";
import { hasFeature, type PlanId } from "@/lib/config/plans";
import { PERMISSION_KEYS, PERMISSION_LABELS, type Permissions, type PermissionKey } from "@/lib/auth/team-access-shared";

interface TeamMember {
  id: string;
  email: string;
  name: string | null;
  role: "admin" | "user";
  status: string;
  invited_at: string;
  accepted_at: string | null;
  permissions: Permissions;
  customized: boolean;
}

interface MembersResponse {
  viewerIsOwner: boolean;
  owner: { user_id: string; name: string | null };
  members: TeamMember[];
}

interface TeamTabProps {
  plan: string;
  isTeamAdmin?: boolean;
}

const ROLE_LABEL: Record<string, string> = { admin: "Admin", user: "User" };

export function TeamTab({ plan, isTeamAdmin = false }: TeamTabProps) {
  const [data, setData] = useState<MembersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("user");
  const [inviting, setInviting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [savingPerm, setSavingPerm] = useState<string | null>(null);

  const fetchMembers = useCallback(() => {
    fetch("/api/team/members")
      .then((r) => r.json())
      .then((d) => {
        if (d && Array.isArray(d.members)) setData(d as MembersResponse);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  useEffect(() => {
    fetchMembers();
  }, [fetchMembers]);

  const isOwner = data?.viewerIsOwner ?? !isTeamAdmin;
  const members = data?.members ?? [];

  const post = async (url: string, body: unknown) => {
    setError("");
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) setError(json.error ?? "Something went wrong");
    return res.ok;
  };

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setSuccess("");
    setInviting(true);
    try {
      if (await post("/api/team/invite", { email: inviteEmail, role: isOwner ? inviteRole : "user" })) {
        setSuccess(`Invite sent to ${inviteEmail}`);
        setInviteEmail("");
        fetchMembers();
      }
    } catch {
      setError("Failed to send invite");
    } finally {
      setInviting(false);
    }
  };

  const handleRemove = async (member: TeamMember) => {
    const label = member.name || member.email;
    if (!window.confirm(`Remove ${label} from your team?`)) return;
    let keepClients = false;
    if (member.status === "active") {
      keepClients = window.confirm(
        `Keep ${label}'s clients in your workspace?\n\nOK: move all of their clients (and any custom products they use) to the workspace owner.\nCancel: their clients leave with them and you'll no longer see them.`,
      );
    }
    setSuccess("");
    const res = await fetch("/api/team/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberId: member.id, keepClients }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(json.error ?? "Couldn't remove member");
      return;
    }
    if (keepClients) {
      const renamedNote = json.renamed?.length ? ` ${json.renamed.length} renamed to avoid duplicates.` : "";
      setSuccess(`Removed ${label}. Moved ${json.moved ?? 0} client records to the owner.${renamedNote}`);
    }
    fetchMembers();
  };

  const handleRoleChange = async (memberId: string, role: string) => {
    if (await post("/api/team/role", { memberId, role })) fetchMembers();
  };

  const handlePermission = async (member: TeamMember, key: PermissionKey, value: boolean) => {
    setSavingPerm(`${member.id}:${key}`);
    const next: Partial<Permissions> = { [key]: value };
    // Edit/delete on teammates' clients need "see all"; turning see-all off
    // turns them off too (the server enforces the same rule).
    if (key === "view_all_clients" && !value) {
      next.edit_all_clients = false;
      next.delete_all_clients = false;
    }
    if ((key === "edit_all_clients" || key === "delete_all_clients") && value) {
      next.view_all_clients = true;
    }
    await post("/api/team/permissions", { memberId: member.id, permissions: next });
    setSavingPerm(null);
    fetchMembers();
  };

  const handleResetPermissions = async (member: TeamMember) => {
    if (await post("/api/team/permissions", { memberId: member.id, reset: true })) fetchMembers();
  };

  const copyInviteLink = (memberId: string) => {
    const url = `${window.location.origin}/invite/${memberId}`;
    navigator.clipboard.writeText(url);
    setCopiedLink(memberId);
    setTimeout(() => setCopiedLink(null), 2000);
  };

  // Show upgrade gate only for plan owners without team access (not admin team members)
  const hasTeamAccess = hasFeature(plan as PlanId, "teamMembers");
  if (!hasTeamAccess && !isTeamAdmin) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent className="py-12 text-center">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-bg-card-hover">
              <Lock className="h-6 w-6 text-text-muted" />
            </div>
            <h3 className="text-lg font-semibold text-foreground mb-2">Team Members</h3>
            <p className="text-sm text-muted-foreground max-w-sm mx-auto mb-6">
              Adding additional seats and team members is only available on the
              Premium plan. Upgrade to invite your team and collaborate.
            </p>
            <Button
              onClick={async () => {
                const res = await fetch("/api/billing/portal", { method: "POST" });
                const d = await res.json();
                if (d.url) window.location.href = d.url;
              }}
            >
              Upgrade to Premium
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const activeCount = members.length;

  return (
    <div className="space-y-6">
      {/* Invite Form */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <UserPlus className="size-5" />
            Invite Team Member
          </CardTitle>
          <CardDescription>
            {activeCount} {activeCount === 1 ? "member" : "members"}.
            {isOwner
              ? " You're the Owner: you see every client and control each person's access."
              : " You can invite and remove Users. Only the Owner can add Admins or change permissions."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {error && <p className="mb-3 text-sm text-red-500">{error}</p>}
          {success && (
            <p className="mb-3 flex items-center gap-1 text-sm text-green-500">
              <CheckCircle className="size-4" /> {success}
            </p>
          )}

          <form onSubmit={handleInvite} className="flex gap-3">
            <Input
              type="email"
              placeholder="teammate@example.com"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              required
              className="flex-1"
            />
            {isOwner && (
              <Select value={inviteRole} onValueChange={(val) => val && setInviteRole(val)}>
                <SelectTrigger className="w-[120px]">
                  <SelectValue className="capitalize" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">User</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
            )}
            <Button type="submit" disabled={inviting}>
              {inviting && <Loader2 className="mr-2 size-4 animate-spin" />}
              Invite
            </Button>
          </form>

          <div className="mt-3 space-y-1 text-xs text-muted-foreground">
            <p><strong>User</strong>: sees and works only on their own clients and reports.</p>
            <p><strong>Admin</strong>: sees and manages every client and report on the team, plus the Team page.</p>
            <p>The Owner can fine-tune each person&apos;s access below.</p>
          </div>
        </CardContent>
      </Card>

      {/* Members List */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Team Members</CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex justify-center py-4">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="space-y-3">
              {/* Owner row */}
              {data && (
                <div className="flex items-center justify-between rounded-lg border border-border-default p-3">
                  <div className="flex-1">
                    <p className="text-sm text-foreground">
                      {data.owner.name ?? "Workspace owner"}
                      {isOwner && <span className="text-muted-foreground"> (you)</span>}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">Full access to everything</p>
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-full bg-gold/15 px-2.5 py-1 text-xs font-medium text-gold">
                    <Crown className="size-3" /> Owner
                  </span>
                </div>
              )}

              {members.length === 0 && (
                <p className="py-4 text-center text-sm text-muted-foreground">
                  No team members yet. Invite someone to get started.
                </p>
              )}

              {members.map((member) => {
                const open = expanded === member.id;
                const canRemove = isOwner || member.role === "user";
                return (
                  <div key={member.id} className="rounded-lg border border-border-default">
                    <div className="flex items-center justify-between p-3">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-foreground truncate">
                          {member.name ? `${member.name} · ` : ""}
                          <span className={member.name ? "text-muted-foreground" : ""}>{member.email}</span>
                        </p>
                        <div className="mt-1 flex items-center gap-2">
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                              member.status === "active"
                                ? "bg-[rgba(74,222,128,0.15)] text-green"
                                : "bg-secondary text-text-dim"
                            }`}
                          >
                            {member.status === "account deleted"
                              ? "Account deleted — remove to free the seat"
                              : member.status.charAt(0).toUpperCase() + member.status.slice(1)}
                          </span>
                          {member.customized && (
                            <span className="text-xs text-muted-foreground">Custom permissions</span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        {isOwner ? (
                          <Select
                            value={member.role}
                            onValueChange={(val) => val && val !== member.role && handleRoleChange(member.id, val)}
                          >
                            <SelectTrigger className="h-8 w-[90px] text-xs">
                              <SelectValue className="capitalize" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="user">User</SelectItem>
                              <SelectItem value="admin">Admin</SelectItem>
                            </SelectContent>
                          </Select>
                        ) : (
                          <span className="rounded-full bg-secondary px-2.5 py-1 text-xs">{ROLE_LABEL[member.role]}</span>
                        )}

                        {isOwner && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 text-xs"
                            onClick={() => setExpanded(open ? null : member.id)}
                            title="Permissions"
                          >
                            {open ? <ChevronDown className="mr-1 size-3.5" /> : <ChevronRight className="mr-1 size-3.5" />}
                            Permissions
                          </Button>
                        )}

                        {member.status === "pending" && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            onClick={() => copyInviteLink(member.id)}
                            title="Copy invite link"
                          >
                            {copiedLink === member.id ? (
                              <CheckCircle className="size-3.5 text-green-500" />
                            ) : (
                              <Copy className="size-3.5" />
                            )}
                          </Button>
                        )}

                        {canRemove && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8 text-red-400 hover:text-red-300"
                            onClick={() => handleRemove(member)}
                            title="Remove member"
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        )}
                      </div>
                    </div>

                    {isOwner && open && (
                      <div className="border-t border-border-default px-4 py-3 space-y-3">
                        <p className="text-xs text-muted-foreground">
                          Everyone always has full control of the clients they create. These switches control access to
                          teammates&apos; clients, exports and team management.
                        </p>
                        {PERMISSION_KEYS.map((key) => {
                          const id = `${member.id}-${key}`;
                          const saving = savingPerm === `${member.id}:${key}`;
                          return (
                            <label key={key} htmlFor={id} className="flex items-start gap-3 cursor-pointer">
                              <Checkbox
                                id={id}
                                checked={member.permissions[key]}
                                disabled={!!savingPerm}
                                onCheckedChange={(v) => handlePermission(member, key, v)}
                                className="mt-0.5"
                              />
                              <span>
                                <span className="text-sm text-foreground">
                                  {PERMISSION_LABELS[key].label}
                                  {saving && <Loader2 className="ml-2 inline size-3 animate-spin" />}
                                </span>
                                <span className="block text-xs text-muted-foreground">
                                  {PERMISSION_LABELS[key].description}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                        {member.customized && (
                          <Button variant="outline" size="sm" className="text-xs" onClick={() => handleResetPermissions(member)}>
                            Reset to {ROLE_LABEL[member.role]} defaults
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
