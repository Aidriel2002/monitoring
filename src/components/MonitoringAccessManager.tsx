"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authFetch } from "@/lib/auth-fetch";
import ConfirmModal, { type ConfirmDialog } from "@/components/ConfirmModal";
import Modal from "@/components/Modal";
import ToastContainer, { type ToastItem } from "@/components/Toast";
import type {
  MonitoringAccessAccount,
  MonitoringProjectFolderOption,
  MonitoringProjectOption,
} from "@/lib/monitoring-access-types";

const INPUT_CLASS =
  "mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500 text-sm bg-white";

export default function MonitoringAccessManager({
  onUpdated,
  compact = false,
}: {
  onUpdated?: () => void;
  compact?: boolean;
}) {
  const [loading, setLoading] = useState(true);
  const [accounts, setAccounts] = useState<MonitoringAccessAccount[]>([]);
  const [projects, setProjects] = useState<MonitoringProjectOption[]>([]);
  const [projectGroups, setProjectGroups] = useState<
    MonitoringProjectFolderOption[]
  >([]);

  // Create / Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [accName, setAccName] = useState("");
  const [accEmail, setAccEmail] = useState("");
  const [accPassword, setAccPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [accProjectIds, setAccProjectIds] = useState<number[]>([]);
  const [accIsActive, setAccIsActive] = useState(true);
  const [saving, setSaving] = useState(false);

  // Project picker filters
  const [projectSearch, setProjectSearch] = useState("");
  const [sharedFilter, setSharedFilter] = useState<"all" | "shared">("all");
  const [credentialFilter, setCredentialFilter] = useState("all");
  const [provinceFilter, setProvinceFilter] = useState("all");

  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialog | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);

  function pushToast(kind: ToastItem["kind"], message: string) {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, kind, message }]);
    if (kind !== "loading") {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4500);
    }
    return id;
  }

  function dismissToast(id: number) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  const loadData = useCallback(async () => {
    try {
      const res = await authFetch("/api/monitoring/access", {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = await res.json();
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      setProjects(Array.isArray(data.projects) ? data.projects : []);
      setProjectGroups(
        Array.isArray(data.projectGroups) ? data.projectGroups : []
      );
    } catch {
      // ignore transient failures
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.groupId, p])),
    [projects]
  );

  const credentials = useMemo(() => {
    const set = new Set<string>();
    for (const p of projects) {
      if (p.credentialName) set.add(p.credentialName);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [projects]);

  const provinces = useMemo(() => {
    const set = new Set<string>();
    for (const p of projects) {
      if (p.province) set.add(p.province);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [projects]);

  const sharedCount = useMemo(
    () => projects.filter((p) => p.isShared).length,
    [projects]
  );

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    return projects.filter((p) => {
      if (sharedFilter === "shared" && !p.isShared) return false;
      if (credentialFilter !== "all" && p.credentialName !== credentialFilter)
        return false;
      if (provinceFilter !== "all" && p.province !== provinceFilter)
        return false;
      if (
        q &&
        !p.name.toLowerCase().includes(q) &&
        !p.credentialName.toLowerCase().includes(q) &&
        !(p.province || "").toLowerCase().includes(q) &&
        !String(p.groupId).includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [projects, projectSearch, sharedFilter, credentialFilter, provinceFilter]);

  function openNewAccount() {
    setEditingUserId(null);
    setAccName("");
    setAccEmail("");
    setAccPassword("");
    setShowPassword(false);
    setAccProjectIds([]);
    setAccIsActive(true);
    setProjectSearch("");
    setSharedFilter("all");
    setCredentialFilter("all");
    setProvinceFilter("all");
    setModalOpen(true);
  }

  function openEditAccount(acc: MonitoringAccessAccount) {
    setEditingUserId(acc.userId);
    setAccName(acc.accountName);
    setAccEmail(acc.email);
    setAccPassword("");
    setShowPassword(false);
    setAccProjectIds([...acc.projectIds]);
    setAccIsActive(acc.isActive);
    setProjectSearch("");
    setSharedFilter("all");
    setCredentialFilter("all");
    setProvinceFilter("all");
    setModalOpen(true);
  }

  function toggleProjectId(groupId: number) {
    setAccProjectIds((prev) =>
      prev.includes(groupId)
        ? prev.filter((id) => id !== groupId)
        : [...prev, groupId]
    );
  }

  function selectVisibleProjects() {
    setAccProjectIds((prev) => {
      const next = new Set(prev);
      for (const p of filteredProjects) next.add(p.groupId);
      return [...next];
    });
  }

  function deselectVisibleProjects() {
    const visible = new Set(filteredProjects.map((p) => p.groupId));
    setAccProjectIds((prev) => prev.filter((id) => !visible.has(id)));
  }

  function applyFolderPreset(folderKey: string) {
    if (!folderKey) return;
    const folder = projectGroups.find((f) => f.key === folderKey);
    if (!folder) return;
    setAccProjectIds((prev) => {
      const next = new Set(prev);
      for (const id of folder.siteIds) next.add(id);
      return [...next];
    });
  }

  async function saveAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!accName.trim()) {
      pushToast("error", "Account name is required.");
      return;
    }
    if (!editingUserId) {
      if (!accEmail.trim() || !accEmail.includes("@")) {
        pushToast("error", "Valid email address is required.");
        return;
      }
      if (accPassword.length < 6) {
        pushToast("error", "Password must be at least 6 characters.");
        return;
      }
    } else if (accPassword && accPassword.length < 6) {
      pushToast("error", "New password must be at least 6 characters.");
      return;
    }

    setSaving(true);
    try {
      const payload = editingUserId
        ? {
            action: "updateAccount",
            userId: editingUserId,
            accountName: accName.trim(),
            projectIds: accProjectIds,
            isActive: accIsActive,
            ...(accPassword ? { newPassword: accPassword } : {}),
          }
        : {
            action: "createAccount",
            accountName: accName.trim(),
            email: accEmail.trim().toLowerCase(),
            password: accPassword,
            projectIds: accProjectIds,
          };

      const res = await authFetch("/api/monitoring/access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        pushToast("error", data.error || "Failed to save monitoring account");
        return;
      }

      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      setModalOpen(false);
      onUpdated?.();
      pushToast(
        "success",
        editingUserId
          ? `Updated Monitoring access for "${accName.trim()}"`
          : `Created Monitoring account "${accName.trim()}"`
      );
    } catch {
      pushToast("error", "Network error saving monitoring account");
    } finally {
      setSaving(false);
    }
  }

  function promptDeleteAccount(acc: MonitoringAccessAccount) {
    setConfirmDialog({
      title: `Delete account "${acc.accountName}"?`,
      message: `This permanently removes the login (${acc.email}) and revokes access to all shared Monitoring projects.`,
      confirmLabel: "Delete Account",
      danger: true,
      onConfirm: async () => {
        try {
          const res = await authFetch("/api/monitoring/access", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "deleteAccount", userId: acc.userId }),
          });
          const data = await res.json();
          if (!res.ok) {
            pushToast("error", data.error || "Failed to delete account");
            return;
          }
          setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
          onUpdated?.();
          pushToast("success", `Deleted Monitoring account "${acc.accountName}"`);
        } catch {
          pushToast("error", "Network error deleting account");
        }
      },
    });
  }

  return (
    <div
      className={
        compact
          ? "space-y-4"
          : "bg-white shadow rounded-lg p-6 space-y-4"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold text-gray-900">
            Monitoring Shared Project Console
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Create Monitoring accounts and select which Ruijie projects each
            account is shared with and allowed to view.
          </p>
        </div>
        <button
          type="button"
          onClick={openNewAccount}
          className="px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-md hover:bg-slate-800"
        >
          + Add Monitoring Account
        </button>
      </div>

      {projects.length === 0 && !loading && (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-md text-xs text-amber-800">
          No Ruijie projects discovered yet. Sync your Ruijie API credentials in{" "}
          <strong>Settings → API Credentials</strong> so projects appear here for
          sharing.
        </div>
      )}

      {loading ? (
        <div className="py-8 text-center text-sm text-gray-500">
          Loading monitoring accounts &amp; projects...
        </div>
      ) : accounts.length === 0 ? (
        <div className="p-6 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg space-y-2">
          <p>No Monitoring viewer accounts created yet.</p>
          <p className="text-xs text-gray-400">
            Click <strong>+ Add Monitoring Account</strong> to create a login
            that can only view the specific Monitoring projects you share with
            it.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-gray-200 border border-gray-200 rounded-lg overflow-hidden">
          {accounts.map((acc) => (
            <div
              key={acc.userId}
              className="p-4 flex flex-wrap items-center justify-between gap-3 bg-white hover:bg-gray-50/70"
            >
              <div className="min-w-0 space-y-1.5 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-gray-900">
                    {acc.accountName}
                  </span>
                  <span className="text-xs text-gray-500 font-mono">
                    {acc.email}
                  </span>
                  <span
                    className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                      acc.isActive
                        ? "bg-emerald-100 text-emerald-800"
                        : "bg-red-100 text-red-700"
                    }`}
                  >
                    {acc.isActive ? "Active" : "Disabled"}
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                    Monitoring Only
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-gray-500">Shared Projects:</span>
                  <strong className="text-blue-700 font-mono">
                    {acc.projectIds.length}
                  </strong>
                  {acc.projectIds.slice(0, 5).map((gid) => {
                    const info = projectMap.get(gid);
                    return (
                      <span
                        key={gid}
                        className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-700 text-[11px]"
                      >
                        {info ? info.name : `Project #${gid}`}
                      </span>
                    );
                  })}
                  {acc.projectIds.length > 5 && (
                    <span className="text-[11px] text-gray-500">
                      +{acc.projectIds.length - 5} more
                    </span>
                  )}
                  {acc.projectIds.length === 0 && (
                    <span className="text-amber-700 text-[11px]">
                      No projects shared yet
                    </span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => openEditAccount(acc)}
                  className="px-3 py-1.5 text-xs font-medium text-blue-600 bg-white border border-blue-500 rounded hover:bg-blue-50"
                >
                  Edit Access / Password
                </button>
                <button
                  type="button"
                  onClick={() => promptDeleteAccount(acc)}
                  className="px-3 py-1.5 text-xs font-medium text-red-600 bg-white border border-red-400 rounded hover:bg-red-50"
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Create / Edit Monitoring Account Modal */}
      <Modal
        wide
        open={modalOpen}
        title={
          editingUserId
            ? `Edit Monitoring Account — ${accName}`
            : "Add Monitoring Account & Share Projects"
        }
        onClose={() => setModalOpen(false)}
      >
        <form onSubmit={saveAccount} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700">
                Account / Team Name *
              </label>
              <input
                type="text"
                required
                value={accName}
                onChange={(e) => setAccName(e.target.value)}
                placeholder="e.g. Camiguin LGU / Region Viewer"
                className={INPUT_CLASS}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700">
                Login Email *
              </label>
              <input
                type="email"
                required
                disabled={Boolean(editingUserId)}
                value={accEmail}
                onChange={(e) => setAccEmail(e.target.value)}
                placeholder="viewer@company.com"
                className={`${INPUT_CLASS} disabled:bg-gray-100 disabled:text-gray-500`}
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700">
              {editingUserId
                ? "New Password (leave blank to keep current password)"
                : "Password (min 6 characters) *"}
            </label>
            <div className="relative mt-1">
              <input
                type={showPassword ? "text" : "password"}
                required={!editingUserId}
                minLength={editingUserId && !accPassword ? undefined : 6}
                value={accPassword}
                onChange={(e) => setAccPassword(e.target.value)}
                placeholder={
                  editingUserId ? "Leave blank to keep unchanged" : "Enter password"
                }
                className="block w-full px-3 py-2 pr-16 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500 text-sm bg-white"
              />
              <button
                type="button"
                onClick={() => setShowPassword((s) => !s)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-800 px-1.5 py-0.5"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
          </div>

          {/* Project Selector */}
          <div className="border-t border-gray-200 pt-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-gray-800">
                  Select Projects Shared With This Account (
                  {accProjectIds.length} of {projects.length} selected)
                </h4>
                <p className="text-[11px] text-gray-500">
                  This user will only view the selected Monitoring projects and
                  their offline status/map markers.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <button
                  type="button"
                  onClick={selectVisibleProjects}
                  className="text-blue-600 hover:underline font-medium"
                >
                  Select Visible
                </button>
                <button
                  type="button"
                  onClick={deselectVisibleProjects}
                  className="text-red-600 hover:underline font-medium"
                >
                  Clear Visible
                </button>
              </div>
            </div>

            {/* Filter controls */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <input
                type="text"
                value={projectSearch}
                onChange={(e) => setProjectSearch(e.target.value)}
                placeholder="Search project, folder, or ID..."
                className="sm:col-span-4 px-2.5 py-1.5 text-xs border border-gray-300 rounded bg-white"
              />
              <select
                value={sharedFilter}
                onChange={(e) =>
                  setSharedFilter(e.target.value as "all" | "shared")
                }
                className="sm:col-span-3 px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
              >
                <option value="all">All Projects ({projects.length})</option>
                <option value="shared">
                  Ruijie Shared Only ({sharedCount})
                </option>
              </select>
              <select
                value={credentialFilter}
                onChange={(e) => setCredentialFilter(e.target.value)}
                className="sm:col-span-3 px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
              >
                <option value="all">All Current Projects</option>
                {credentials.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <select
                value={provinceFilter}
                onChange={(e) => setProvinceFilter(e.target.value)}
                className="sm:col-span-2 px-2 py-1.5 text-xs border border-gray-300 rounded bg-white"
              >
                <option value="all">All Provinces</option>
                {provinces.map((pr) => (
                  <option key={pr} value={pr}>
                    {pr}
                  </option>
                ))}
              </select>
            </div>

            {projectGroups.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <select
                  defaultValue=""
                  onChange={(e) => {
                    applyFolderPreset(e.target.value);
                    e.target.value = "";
                  }}
                  className="px-2.5 py-1 text-xs border border-blue-300 rounded bg-blue-50/50 text-blue-900 font-medium"
                >
                  <option value="">
                    + Quick-add current project ({projectGroups.length})...
                  </option>
                  {projectGroups.map((fg) => (
                    <option key={fg.key} value={fg.key}>
                      {fg.key.startsWith("cred:")
                        ? `${fg.name} (${fg.siteIds.length} ${fg.siteIds.length === 1 ? "site" : "sites"})`
                        : `${fg.credentialName}: ${fg.name} (${fg.siteIds.length} sites)`}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="max-h-60 overflow-y-auto border border-gray-200 rounded-md divide-y divide-gray-100">
              {filteredProjects.length === 0 ? (
                <div className="p-4 text-center text-xs text-gray-500">
                  No projects match the active filter.
                </div>
              ) : (
                filteredProjects.map((p) => {
                  const checked = accProjectIds.includes(p.groupId);
                  return (
                    <label
                      key={p.groupId}
                      className={`flex items-center gap-2.5 px-3 py-2 text-xs cursor-pointer ${
                        checked ? "bg-blue-50/70" : "hover:bg-gray-50"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProjectId(p.groupId)}
                        className="h-4 w-4 text-blue-600 rounded border-gray-300 shrink-0"
                      />
                      <span className="font-medium text-gray-900 flex-1 truncate">
                        {p.name}
                      </span>
                      {typeof p.deviceCount === "number" && p.deviceCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px] font-mono shrink-0">
                          {p.deviceCount} dev
                        </span>
                      )}
                      {p.isShared && (
                        <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 text-[10px] font-semibold shrink-0">
                          Shared{p.tenantName ? ` · ${p.tenantName}` : ""}
                        </span>
                      )}
                      {p.credentialName && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] shrink-0">
                          {p.credentialName}
                        </span>
                      )}
                      {p.province && (
                        <span className="text-[10px] text-gray-500 shrink-0">
                          {p.province}
                        </span>
                      )}
                    </label>
                  );
                })
              )}
            </div>
          </div>

          {editingUserId && (
            <div className="border-t border-gray-200 pt-3 text-xs">
              <label className="flex items-center gap-2 text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={accIsActive}
                  onChange={(e) => setAccIsActive(e.target.checked)}
                  className="h-4 w-4 text-blue-600 rounded border-gray-300"
                />
                Account active (uncheck to suspend login without deleting)
              </label>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50"
            >
              {saving
                ? "Saving..."
                : editingUserId
                  ? "Save Account"
                  : "Create Account"}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        dialog={confirmDialog}
        onCancel={() => setConfirmDialog(null)}
      />
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
