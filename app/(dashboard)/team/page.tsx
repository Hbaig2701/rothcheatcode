"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Search, Download, Users, FileText, UserCheck, ArrowRightLeft, X } from "lucide-react";
import { Button } from "@/components/ui/button";

interface Advisor {
  user_id: string;
  name: string;
  email: string | null;
  role: "owner" | "admin" | "user";
  is_you: boolean;
  client_count: number;
  new_clients_30d: number;
  report_count: number;
  reports_30d: number;
  last_report_at: string | null;
  last_active_at: string | null;
}

interface TeamClient {
  id: string;
  name: string;
  advisor_id: string;
  product: string | null;
  carrier: string | null;
  qualified_account_value: number | null;
  scenario_count: number;
  created_at: string;
  last_updated: string;
  report_count: number;
  last_report_at: string | null;
}

interface TeamReport {
  id: string;
  advisor_id: string;
  client_id: string | null;
  client_primary_id: string | null;
  client_name: string | null;
  report_type: string;
  file_name: string;
  file_size: number;
  created_at: string;
  product: string | null;
}

interface Overview {
  viewer: { role: string; canReassign: boolean; canExport: boolean };
  advisors: Advisor[];
  clients: TeamClient[];
  reports: TeamReport[];
  reportsTruncated: boolean;
}

type Tab = "advisors" | "clients" | "reports";

const ROLE_LABEL = { owner: "Owner", admin: "Admin", user: "User" } as const;
const REPORT_TYPE_LABEL: Record<string, string> = { growth: "Growth", guaranteed_income: "Guaranteed Income" };

const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "—";
const fmtMoney = (cents: number | null) =>
  cents == null ? "—" : `$${Math.round(cents / 100).toLocaleString()}`;

const selectCls =
  "py-2.5 px-3 bg-bg-input border border-border-default rounded-[10px] text-sm text-foreground focus:outline-none focus:border-border-hover";
const inputCls =
  "py-2.5 px-3 bg-bg-input border border-border-default rounded-[10px] text-sm text-foreground placeholder:text-text-dim focus:outline-none focus:border-border-hover";

export default function TeamPage() {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("advisors");

  // Shared filters
  const [advisor, setAdvisor] = useState("all");
  const [search, setSearch] = useState("");
  const [product, setProduct] = useState("all");
  // Report-only filters
  const [reportType, setReportType] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const [reassigning, setReassigning] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch("/api/team/overview")
      .then(async (r) => {
        const json = await r.json();
        if (!r.ok) throw new Error(json.error ?? "Failed to load team");
        setData(json as Overview);
        setError(null);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const advisorName = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of data?.advisors ?? []) m.set(a.user_id, a.is_you ? `${a.name} (you)` : a.name);
    return m;
  }, [data]);

  const products = useMemo(
    () => [...new Set((data?.clients ?? []).map((c) => c.product).filter((p): p is string => !!p))].sort(),
    [data],
  );

  const q = search.trim().toLowerCase();
  const filteredClients = useMemo(
    () =>
      (data?.clients ?? []).filter(
        (c) =>
          (advisor === "all" || c.advisor_id === advisor) &&
          (product === "all" || c.product === product) &&
          (!q || c.name.toLowerCase().includes(q)),
      ),
    [data, advisor, product, q],
  );

  const filteredReports = useMemo(() => {
    const fromIso = from ? new Date(`${from}T00:00:00`).toISOString() : null;
    const toIso = to ? new Date(`${to}T23:59:59.999`).toISOString() : null;
    return (data?.reports ?? []).filter(
      (r) =>
        (advisor === "all" || r.advisor_id === advisor) &&
        (product === "all" || r.product === product) &&
        (reportType === "all" || r.report_type === reportType) &&
        (!fromIso || r.created_at >= fromIso) &&
        (!toIso || r.created_at <= toIso) &&
        (!q || (r.client_name ?? "").toLowerCase().includes(q) || r.file_name.toLowerCase().includes(q)),
    );
  }, [data, advisor, product, reportType, from, to, q]);

  const filtersActive =
    advisor !== "all" || product !== "all" || reportType !== "all" || !!from || !!to || !!search;
  const clearFilters = () => {
    setAdvisor("all");
    setProduct("all");
    setReportType("all");
    setFrom("");
    setTo("");
    setSearch("");
  };

  const showAdvisor = (id: string, next: Tab) => {
    setAdvisor(id);
    setTab(next);
  };

  const reassign = async (client: TeamClient, toUserId: string) => {
    if (toUserId === client.advisor_id) return;
    const toName = advisorName.get(toUserId) ?? "that advisor";
    if (!window.confirm(`Move "${client.name}" (and all ${client.scenario_count} scenario${client.scenario_count === 1 ? "" : "s"}) to ${toName}?`)) return;
    setReassigning(client.id);
    setActionMsg(null);
    try {
      const res = await fetch("/api/team/reassign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: client.id, toUserId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setActionMsg({ ok: false, text: json.error ?? "Couldn't move the client" });
      else {
        setActionMsg({ ok: true, text: `Moved "${client.name}" to ${toName}.` });
        load();
      }
    } finally {
      setReassigning(null);
    }
  };

  const download = async (report: TeamReport) => {
    setDownloadingId(report.id);
    try {
      const res = await fetch(`/api/reports/${report.id}/download`);
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error ?? "Download failed");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = report.file_name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setActionMsg({ ok: false, text: (e as Error).message });
    } finally {
      setDownloadingId(null);
    }
  };

  if (loading) {
    return (
      <div className="p-9 flex items-center justify-center h-64">
        <Loader2 className="h-8 w-8 animate-spin text-text-dim" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="p-9">
        <h1 className="font-display text-[30px] font-normal text-foreground mb-4">Team</h1>
        <p className="text-text-muted">{error ?? "Couldn't load the team view."}</p>
      </div>
    );
  }

  const thirtyDayReports = data.advisors.reduce((s, a) => s + a.reports_30d, 0);
  const thirtyDayClients = data.advisors.reduce((s, a) => s + a.new_clients_30d, 0);

  return (
    <div className="p-9">
      <div className="mb-8">
        <h1 className="font-display text-[30px] font-normal text-foreground">Team</h1>
        <p className="text-base text-text-dim mt-1.5">
          Every advisor&apos;s clients and reports in your workspace.
        </p>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        {[
          { label: "Advisors", value: data.advisors.length, icon: Users },
          { label: "Clients", value: data.clients.length, sub: `${thirtyDayClients} new in 30 days`, icon: UserCheck },
          { label: "Reports", value: data.reports.length, sub: `${thirtyDayReports} in 30 days`, icon: FileText },
          {
            label: "Active this week",
            value: data.advisors.filter((a) => a.last_active_at && Date.now() - new Date(a.last_active_at).getTime() < 7 * 86400000).length,
            sub: `of ${data.advisors.length} advisors`,
            icon: Users,
          },
        ].map((s) => (
          <div key={s.label} className="rounded-[14px] border border-border-default bg-bg-card p-5">
            <div className="flex items-center gap-2 text-sm text-text-dim">
              <s.icon className="size-4" /> {s.label}
            </div>
            <p className="mt-2 text-2xl font-semibold text-foreground tabular-nums">{s.value.toLocaleString()}</p>
            {s.sub && <p className="mt-1 text-xs text-text-dim">{s.sub}</p>}
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b border-border-default mb-5">
        {(["advisors", "clients", "reports"] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`px-4 py-2.5 text-sm font-medium -mb-px border-b-2 transition-colors ${
              tab === t ? "border-gold text-foreground" : "border-transparent text-text-muted hover:text-foreground"
            }`}
          >
            {t === "advisors" ? "Advisors" : t === "clients" ? `Clients (${filteredClients.length})` : `Reports (${filteredReports.length})`}
          </button>
        ))}
      </div>

      {actionMsg && (
        <div className={`mb-4 flex items-center justify-between rounded-[10px] border px-4 py-2.5 text-sm ${actionMsg.ok ? "border-green/30 text-green" : "border-red/30 text-red"}`}>
          {actionMsg.text}
          <button type="button" onClick={() => setActionMsg(null)} aria-label="Dismiss"><X className="size-4" /></button>
        </div>
      )}

      {/* Filters (clients + reports) */}
      {tab !== "advisors" && (
        <div className="flex flex-wrap items-center gap-3 mb-5">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-text-dim" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search client..."
              className={`${inputCls} pl-9 w-56`}
            />
          </div>
          <select value={advisor} onChange={(e) => setAdvisor(e.target.value)} className={selectCls} aria-label="Advisor">
            <option value="all">All advisors</option>
            {data.advisors.map((a) => (
              <option key={a.user_id} value={a.user_id}>{advisorName.get(a.user_id)}</option>
            ))}
          </select>
          {products.length > 0 && (
            <select value={product} onChange={(e) => setProduct(e.target.value)} className={`${selectCls} max-w-[260px]`} aria-label="Product">
              <option value="all">All products</option>
              {products.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          )}
          {tab === "reports" && (
            <>
              <select value={reportType} onChange={(e) => setReportType(e.target.value)} className={selectCls} aria-label="Report type">
                <option value="all">All report types</option>
                <option value="growth">Growth</option>
                <option value="guaranteed_income">Guaranteed Income</option>
              </select>
              <label className="flex items-center gap-2 text-sm text-text-dim">
                From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={inputCls} />
              </label>
              <label className="flex items-center gap-2 text-sm text-text-dim">
                To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={inputCls} />
              </label>
            </>
          )}
          {filtersActive && (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <X className="mr-1 size-3.5" /> Clear
            </Button>
          )}
        </div>
      )}

      <div className="rounded-[14px] border border-border-default bg-bg-card overflow-x-auto">
        {tab === "advisors" && (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border-default text-left text-xs uppercase tracking-wide text-text-dim">
                <th className="px-4 py-3 font-medium">Advisor</th>
                <th className="px-4 py-3 font-medium">Role</th>
                <th className="px-4 py-3 font-medium text-right">Clients</th>
                <th className="px-4 py-3 font-medium text-right">New (30d)</th>
                <th className="px-4 py-3 font-medium text-right">Reports</th>
                <th className="px-4 py-3 font-medium text-right">Reports (30d)</th>
                <th className="px-4 py-3 font-medium">Last report</th>
                <th className="px-4 py-3 font-medium">Last active</th>
              </tr>
            </thead>
            <tbody>
              {data.advisors.map((a) => (
                <tr key={a.user_id} className="border-b border-border-default/60 last:border-0">
                  <td className="px-4 py-3">
                    <p className="text-foreground">{advisorName.get(a.user_id)}</p>
                    {a.email && a.email !== a.name && <p className="text-xs text-text-dim">{a.email}</p>}
                  </td>
                  <td className="px-4 py-3 text-text-muted">{ROLE_LABEL[a.role]}</td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    <button type="button" className="text-foreground hover:text-gold underline-offset-2 hover:underline" onClick={() => showAdvisor(a.user_id, "clients")}>
                      {a.client_count}
                    </button>
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-text-muted">{a.new_clients_30d}</td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    <button type="button" className="text-foreground hover:text-gold underline-offset-2 hover:underline" onClick={() => showAdvisor(a.user_id, "reports")}>
                      {a.report_count}
                    </button>
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums text-text-muted">{a.reports_30d}</td>
                  <td className="px-4 py-3 text-text-muted">{fmtDate(a.last_report_at)}</td>
                  <td className="px-4 py-3 text-text-muted">{fmtDate(a.last_active_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {tab === "clients" && (
          filteredClients.length === 0 ? (
            <p className="p-8 text-center text-sm text-text-dim">No clients match these filters.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border-default text-left text-xs uppercase tracking-wide text-text-dim">
                  <th className="px-4 py-3 font-medium">Client</th>
                  <th className="px-4 py-3 font-medium">Advisor</th>
                  <th className="px-4 py-3 font-medium">Product</th>
                  <th className="px-4 py-3 font-medium text-right">Qualified</th>
                  <th className="px-4 py-3 font-medium text-right">Scenarios</th>
                  <th className="px-4 py-3 font-medium text-right">Reports</th>
                  <th className="px-4 py-3 font-medium">Last updated</th>
                  {data.viewer.canReassign && <th className="px-4 py-3 font-medium">Reassign</th>}
                </tr>
              </thead>
              <tbody>
                {filteredClients.map((c) => (
                  <tr key={c.id} className="border-b border-border-default/60 last:border-0">
                    <td className="px-4 py-3">
                      <a href={`/clients/${c.id}`} className="text-foreground hover:text-gold hover:underline underline-offset-2">{c.name}</a>
                    </td>
                    <td className="px-4 py-3 text-text-muted">{advisorName.get(c.advisor_id) ?? "—"}</td>
                    <td className="px-4 py-3 text-text-muted max-w-[240px] truncate" title={c.product ?? undefined}>{c.product ?? "—"}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-muted">{fmtMoney(c.qualified_account_value)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-muted">{c.scenario_count}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-text-muted">{c.report_count}</td>
                    <td className="px-4 py-3 text-text-muted">{fmtDate(c.last_updated)}</td>
                    {data.viewer.canReassign && (
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          {reassigning === c.id ? (
                            <Loader2 className="size-4 animate-spin text-text-dim" />
                          ) : (
                            <ArrowRightLeft className="size-3.5 text-text-dim" />
                          )}
                          <select
                            value={c.advisor_id}
                            disabled={!!reassigning}
                            onChange={(e) => reassign(c, e.target.value)}
                            className={`${selectCls} py-1.5`}
                            aria-label={`Reassign ${c.name}`}
                          >
                            {data.advisors.map((a) => (
                              <option key={a.user_id} value={a.user_id}>{advisorName.get(a.user_id)}</option>
                            ))}
                          </select>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )
        )}

        {tab === "reports" && (
          filteredReports.length === 0 ? (
            <p className="p-8 text-center text-sm text-text-dim">No reports match these filters.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border-default text-left text-xs uppercase tracking-wide text-text-dim">
                  <th className="px-4 py-3 font-medium">Generated</th>
                  <th className="px-4 py-3 font-medium">Client</th>
                  <th className="px-4 py-3 font-medium">Advisor</th>
                  <th className="px-4 py-3 font-medium">Type</th>
                  <th className="px-4 py-3 font-medium">Product</th>
                  {data.viewer.canExport && <th className="px-4 py-3 font-medium" />}
                </tr>
              </thead>
              <tbody>
                {filteredReports.map((r) => (
                  <tr key={r.id} className="border-b border-border-default/60 last:border-0">
                    <td className="px-4 py-3 text-text-muted whitespace-nowrap">{fmtDate(r.created_at)}</td>
                    <td className="px-4 py-3">
                      {r.client_primary_id ? (
                        <a href={`/clients/${r.client_primary_id}`} className="text-foreground hover:text-gold hover:underline underline-offset-2">{r.client_name ?? "Client"}</a>
                      ) : (
                        <span className="text-foreground">{r.client_name ?? "—"}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-text-muted">{advisorName.get(r.advisor_id) ?? "—"}</td>
                    <td className="px-4 py-3 text-text-muted">{REPORT_TYPE_LABEL[r.report_type] ?? r.report_type}</td>
                    <td className="px-4 py-3 text-text-muted max-w-[240px] truncate" title={r.product ?? undefined}>{r.product ?? "—"}</td>
                    {data.viewer.canExport && (
                      <td className="px-4 py-3 text-right">
                        <Button variant="ghost" size="sm" disabled={downloadingId === r.id} onClick={() => download(r)}>
                          {downloadingId === r.id ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          )
        )}
      </div>
      {tab === "reports" && data.reportsTruncated && (
        <p className="mt-3 text-xs text-text-dim">Showing the 2,000 most recent reports.</p>
      )}
    </div>
  );
}
