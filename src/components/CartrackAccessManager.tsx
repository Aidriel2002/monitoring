"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { authFetch } from "@/lib/auth-fetch";
import ConfirmModal, { type ConfirmDialog } from "@/components/ConfirmModal";
import Modal from "@/components/Modal";
import ToastContainer, { type ToastItem } from "@/components/Toast";
import {
  computeAllowedVehicleKeys,
  type CartrackBranchAccount,
  type CartrackVehicleGroup,
} from "@/lib/cartrack-access-types";
import { notifyCartrackSettingsUpdated } from "@/lib/cartrack-types";

interface AccessVehicleSummary {
  vehicleKey: string;
  registration: string;
  displayName: string;
  vehicleTypeId: string;
  vehicleTypeName: string;
  photoUrl: string | null;
}

const INPUT_CLASS =
  "mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500 text-sm bg-white";

export default function CartrackAccessManager({
  onUpdated,
  compact = false,
}: {
  onUpdated?: () => void;
  compact?: boolean;
}) {
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"accounts" | "groups">("accounts");
  const [groups, setGroups] = useState<CartrackVehicleGroup[]>([]);
  const [accounts, setAccounts] = useState<CartrackBranchAccount[]>([]);
  const [vehicles, setVehicles] = useState<AccessVehicleSummary[]>([]);

  // Vehicle Group editor modal
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState("");
  const [groupDescription, setGroupDescription] = useState("");
  const [groupVehicleKeys, setGroupVehicleKeys] = useState<string[]>([]);
  const [groupSearch, setGroupSearch] = useState("");
  const [savingGroup, setSavingGroup] = useState(false);

  // Branch Account create/edit modal
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [accBranchName, setAccBranchName] = useState("");
  const [accEmail, setAccEmail] = useState("");
  const [accPassword, setAccPassword] = useState("");
  const [showAccPassword, setShowAccPassword] = useState(false);
  const [accGroupIds, setAccGroupIds] = useState<string[]>([]);
  const [accVehicleKeys, setAccVehicleKeys] = useState<string[]>([]);
  const [accCanMarkServiced, setAccCanMarkServiced] = useState(false);
  const [accCanEditVehicles, setAccCanEditVehicles] = useState(false);
  const [accIsActive, setAccIsActive] = useState(true);
  const [showDirectVehicles, setShowDirectVehicles] = useState(false);
  const [accVehicleSearch, setAccVehicleSearch] = useState("");
  const [savingAccount, setSavingAccount] = useState(false);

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

  const loadAccessData = useCallback(async () => {
    try {
      const res = await authFetch("/api/cartrack/access", {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = await res.json();
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      setVehicles(Array.isArray(data.vehicles) ? data.vehicles : []);
    } catch {
      // ignore network error on mount
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccessData();
  }, [loadAccessData]);

  const vehicleMap = useMemo(
    () => new Map(vehicles.map((v) => [v.vehicleKey, v])),
    [vehicles]
  );

  const filteredGroupVehicles = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    if (!q) return vehicles;
    return vehicles.filter(
      (v) =>
        v.displayName.toLowerCase().includes(q) ||
        v.registration.toLowerCase().includes(q) ||
        v.vehicleTypeName.toLowerCase().includes(q)
    );
  }, [vehicles, groupSearch]);

  const filteredAccountVehicles = useMemo(() => {
    const q = accVehicleSearch.trim().toLowerCase();
    if (!q) return vehicles;
    return vehicles.filter(
      (v) =>
        v.displayName.toLowerCase().includes(q) ||
        v.registration.toLowerCase().includes(q) ||
        v.vehicleTypeName.toLowerCase().includes(q)
    );
  }, [vehicles, accVehicleSearch]);

  const previewAssignedVehiclesCount = useMemo(
    () =>
      computeAllowedVehicleKeys(
        { groupIds: accGroupIds, vehicleKeys: accVehicleKeys },
        groups
      ).length,
    [accGroupIds, accVehicleKeys, groups]
  );

  function openNewGroup() {
    setEditingGroupId(null);
    setGroupName("");
    setGroupDescription("");
    setGroupVehicleKeys([]);
    setGroupSearch("");
    setGroupModalOpen(true);
  }

  function openEditGroup(grp: CartrackVehicleGroup) {
    setEditingGroupId(grp.id);
    setGroupName(grp.name);
    setGroupDescription(grp.description);
    setGroupVehicleKeys([...grp.vehicleKeys]);
    setGroupSearch("");
    setGroupModalOpen(true);
  }

  function toggleGroupVehicle(vehicleKey: string) {
    setGroupVehicleKeys((prev) =>
      prev.includes(vehicleKey)
        ? prev.filter((k) => k !== vehicleKey)
        : [...prev, vehicleKey]
    );
  }

  async function saveGroup(e: React.FormEvent) {
    e.preventDefault();
    if (!groupName.trim()) {
      pushToast("error", "Group name is required.");
      return;
    }
    setSavingGroup(true);
    try {
      const res = await authFetch("/api/cartrack/access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "saveGroup",
          id: editingGroupId || undefined,
          name: groupName.trim(),
          description: groupDescription.trim(),
          vehicleKeys: groupVehicleKeys,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        pushToast("error", data.error || "Failed to save vehicle group");
        return;
      }
      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      if (Array.isArray(data.vehicles)) setVehicles(data.vehicles);
      setGroupModalOpen(false);
      notifyCartrackSettingsUpdated();
      onUpdated?.();
      pushToast(
        "success",
        editingGroupId
          ? `Updated vehicle group "${groupName.trim()}"`
          : `Created vehicle group "${groupName.trim()}"`
      );
    } catch {
      pushToast("error", "Network error saving vehicle group");
    } finally {
      setSavingGroup(false);
    }
  }

  function promptDeleteGroup(grp: CartrackVehicleGroup) {
    setConfirmDialog({
      title: `Delete group "${grp.name}"?`,
      message:
        "Branch accounts assigned to this group will immediately lose access to its vehicles unless covered by another assigned group.",
      confirmLabel: "Delete Group",
      danger: true,
      onConfirm: async () => {
        try {
          const res = await authFetch("/api/cartrack/access", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "deleteGroup", groupId: grp.id }),
          });
          const data = await res.json();
          if (!res.ok) {
            pushToast("error", data.error || "Failed to delete group");
            return;
          }
          setGroups(Array.isArray(data.groups) ? data.groups : []);
          setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
          notifyCartrackSettingsUpdated();
          onUpdated?.();
          pushToast("success", `Deleted group "${grp.name}"`);
        } catch {
          pushToast("error", "Network error deleting group");
        }
      },
    });
  }

  function openNewAccount() {
    setEditingUserId(null);
    setAccBranchName("");
    setAccEmail("");
    setAccPassword("");
    setShowAccPassword(false);
    setAccGroupIds([]);
    setAccVehicleKeys([]);
    setAccCanMarkServiced(false);
    setAccCanEditVehicles(false);
    setAccIsActive(true);
    setShowDirectVehicles(false);
    setAccVehicleSearch("");
    setAccountModalOpen(true);
  }

  function openEditAccount(acc: CartrackBranchAccount) {
    setEditingUserId(acc.userId);
    setAccBranchName(acc.branchName);
    setAccEmail(acc.email);
    setAccPassword("");
    setShowAccPassword(false);
    setAccGroupIds([...acc.groupIds]);
    setAccVehicleKeys([...acc.vehicleKeys]);
    setAccCanMarkServiced(acc.canMarkServiced);
    setAccCanEditVehicles(acc.canEditVehicles);
    setAccIsActive(acc.isActive);
    setShowDirectVehicles(acc.vehicleKeys.length > 0);
    setAccVehicleSearch("");
    setAccountModalOpen(true);
  }

  function toggleAccountGroup(groupId: string) {
    setAccGroupIds((prev) =>
      prev.includes(groupId)
        ? prev.filter((id) => id !== groupId)
        : [...prev, groupId]
    );
  }

  function toggleAccountVehicle(vehicleKey: string) {
    setAccVehicleKeys((prev) =>
      prev.includes(vehicleKey)
        ? prev.filter((k) => k !== vehicleKey)
        : [...prev, vehicleKey]
    );
  }

  async function saveAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!accBranchName.trim()) {
      pushToast("error", "Branch or user name is required.");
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

    setSavingAccount(true);
    try {
      const payload = editingUserId
        ? {
            action: "updateAccount",
            userId: editingUserId,
            branchName: accBranchName.trim(),
            groupIds: accGroupIds,
            vehicleKeys: accVehicleKeys,
            canMarkServiced: accCanMarkServiced,
            canEditVehicles: accCanEditVehicles,
            isActive: accIsActive,
            ...(accPassword ? { newPassword: accPassword } : {}),
          }
        : {
            action: "createAccount",
            branchName: accBranchName.trim(),
            email: accEmail.trim().toLowerCase(),
            password: accPassword,
            groupIds: accGroupIds,
            vehicleKeys: accVehicleKeys,
            canMarkServiced: accCanMarkServiced,
            canEditVehicles: accCanEditVehicles,
          };

      const res = await authFetch("/api/cartrack/access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        pushToast("error", data.error || "Failed to save branch account");
        return;
      }

      setGroups(Array.isArray(data.groups) ? data.groups : []);
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      setAccountModalOpen(false);
      notifyCartrackSettingsUpdated();
      onUpdated?.();
      pushToast(
        "success",
        editingUserId
          ? `Updated access for "${accBranchName.trim()}"`
          : `Created branch account "${accBranchName.trim()}"`
      );
    } catch {
      pushToast("error", "Network error saving branch account");
    } finally {
      setSavingAccount(false);
    }
  }

  function promptDeleteAccount(acc: CartrackBranchAccount) {
    setConfirmDialog({
      title: `Delete account "${acc.branchName}"?`,
      message: `This permanently deletes the login (${acc.email}) and revokes all Cartrack access for this branch.`,
      confirmLabel: "Delete Account",
      danger: true,
      onConfirm: async () => {
        try {
          const res = await authFetch("/api/cartrack/access", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "deleteAccount", userId: acc.userId }),
          });
          const data = await res.json();
          if (!res.ok) {
            pushToast("error", data.error || "Failed to delete account");
            return;
          }
          setGroups(Array.isArray(data.groups) ? data.groups : []);
          setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
          notifyCartrackSettingsUpdated();
          onUpdated?.();
          pushToast("success", `Deleted branch account "${acc.branchName}"`);
        } catch {
          pushToast("error", "Network error deleting account");
        }
      },
    });
  }

  return (
    <div className={compact ? "space-y-4" : "bg-white shadow rounded-lg p-6 space-y-4"}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold text-gray-900">
            Branch Access Control &amp; Vehicle Groups
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            Organize vehicles into groups, create branch user accounts, and control
            exactly which vehicles each branch can see.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={openNewGroup}
            className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-600 rounded-md hover:bg-blue-50"
          >
            + Create Vehicle Group
          </button>
          <button
            type="button"
            onClick={openNewAccount}
            className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 rounded-md hover:bg-emerald-700"
          >
            + Add User Account
          </button>
        </div>
      </div>

      {vehicles.length === 0 && !loading && (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-md text-xs text-amber-800">
          No Cartrack vehicles synced yet. Go to <strong>Settings &rarr; Cartrack</strong>{" "}
          and click <strong>Test &amp; Sync Vehicles</strong> so vehicles appear for group assignment.
        </div>
      )}

      {/* Sub-tabs */}
      <div className="flex gap-1 border-b border-gray-200">
        <button
          type="button"
          onClick={() => setTab("accounts")}
          className={`px-3.5 py-2 text-xs font-semibold border-b-2 -mb-px ${
            tab === "accounts"
              ? "border-blue-600 text-blue-600"
              : "border-transparent text-gray-500 hover:text-gray-700"
          }`}
        >
          Branch Accounts ({accounts.length})
        </button>
        <button
          type="button"
          onClick={() => setTab("groups")}
          className={`px-3.5 py-2 text-xs font-semibold border-b-2 -mb-px ${
            tab === "groups"
              ? "border-blue-600 text-blue-600"
              : "border-transparent text-gray-500 hover:text-gray-700"
          }`}
        >
          Vehicle Groups ({groups.length})
        </button>
      </div>

      {loading ? (
        <div className="py-8 text-center text-sm text-gray-500">
          Loading branch accounts &amp; vehicle groups...
        </div>
      ) : tab === "accounts" ? (
        accounts.length === 0 ? (
          <div className="p-6 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg space-y-2">
            <p>No branch accounts created yet.</p>
            <p className="text-xs text-gray-400">
              Click <strong>+ Create Vehicle Group</strong> to group vehicles, then{" "}
              <strong>+ Add User Account</strong> to create a branch login that can only view its assigned vehicles.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-gray-200 border border-gray-200 rounded-lg overflow-hidden">
            {accounts.map((acc) => {
              const allowedKeys = computeAllowedVehicleKeys(acc, groups);
              const assignedGroupNames = acc.groupIds
                .map((gid) => groups.find((g) => g.id === gid))
                .filter((g): g is CartrackVehicleGroup => Boolean(g));

              return (
                <div
                  key={acc.userId}
                  className="p-4 flex flex-wrap items-center justify-between gap-3 bg-white hover:bg-gray-50/70"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-gray-900">
                        {acc.branchName}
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
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">
                        {acc.canMarkServiced ? "Can Mark Maintenance" : "View Only"}
                      </span>
                      {acc.canEditVehicles && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-800">
                          Can Edit Vehicles
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-gray-500">Access:</span>
                      <strong className="text-blue-700">
                        {allowedKeys.length} vehicle(s)
                      </strong>
                      {assignedGroupNames.map((g) => (
                        <span
                          key={g.id}
                          className="px-2 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-800 text-[11px]"
                        >
                          {g.name} ({g.vehicleKeys.length})
                        </span>
                      ))}
                      {acc.vehicleKeys.length > 0 && (
                        <span className="px-2 py-0.5 rounded bg-purple-50 border border-purple-200 text-purple-800 text-[11px]">
                          +{acc.vehicleKeys.length} direct vehicle(s)
                        </span>
                      )}
                      {allowedKeys.length === 0 && (
                        <span className="text-amber-700 text-[11px]">
                          No vehicles assigned yet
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
              );
            })}
          </div>
        )
      ) : groups.length === 0 ? (
        <div className="p-6 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg space-y-2">
          <p>No vehicle groups created yet.</p>
          <p className="text-xs text-gray-400">
            Click <strong>+ Create Vehicle Group</strong> to bundle vehicles by branch, region, or team.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {groups.map((grp) => {
            const assignedBranches = accounts.filter((a) =>
              a.groupIds.includes(grp.id)
            ).length;
            return (
              <div
                key={grp.id}
                className="border border-gray-200 rounded-lg p-4 bg-gray-50/60 flex flex-col justify-between gap-3"
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-gray-900">
                        {grp.name}
                      </h4>
                      {grp.description && (
                        <p className="text-xs text-gray-500">{grp.description}</p>
                      )}
                    </div>
                    <span className="text-xs font-semibold px-2 py-0.5 rounded bg-blue-100 text-blue-800 shrink-0">
                      {grp.vehicleKeys.length} vehicle(s)
                    </span>
                  </div>

                  {grp.vehicleKeys.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {grp.vehicleKeys.slice(0, 6).map((vk) => {
                        const info = vehicleMap.get(vk);
                        return (
                          <span
                            key={vk}
                            className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-gray-200 text-gray-700"
                          >
                            {info ? info.displayName : vk}
                          </span>
                        );
                      })}
                      {grp.vehicleKeys.length > 6 && (
                        <span className="text-[11px] text-gray-500 px-1 py-0.5">
                          +{grp.vehicleKeys.length - 6} more
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-gray-200 text-xs">
                  <span className="text-gray-500">
                    Assigned to {assignedBranches} branch account(s)
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => openEditGroup(grp)}
                      className="px-2.5 py-1 text-blue-600 bg-white border border-blue-500 rounded hover:bg-blue-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => promptDeleteGroup(grp)}
                      className="px-2.5 py-1 text-red-600 bg-white border border-red-400 rounded hover:bg-red-50"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Vehicle Group Modal */}
      <Modal
        open={groupModalOpen}
        title={editingGroupId ? `Edit Vehicle Group — ${groupName}` : "Create Vehicle Group"}
        onClose={() => setGroupModalOpen(false)}
      >
        <form onSubmit={saveGroup} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700">
                Group Name *
              </label>
              <input
                type="text"
                required
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder="e.g. CDO Branch Fleet"
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700">
                Description (Optional)
              </label>
              <input
                type="text"
                value={groupDescription}
                onChange={(e) => setGroupDescription(e.target.value)}
                placeholder="e.g. Northern Mindanao trucks & vans"
                className={INPUT_CLASS}
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-semibold text-gray-700">
                Select Vehicles in Group ({groupVehicleKeys.length} of{" "}
                {vehicles.length} selected)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={groupSearch}
                  onChange={(e) => setGroupSearch(e.target.value)}
                  placeholder="Search vehicle..."
                  className="px-2.5 py-1 text-xs border border-gray-300 rounded w-40"
                />
                <button
                  type="button"
                  onClick={() =>
                    setGroupVehicleKeys(vehicles.map((v) => v.vehicleKey))
                  }
                  className="text-xs text-blue-600 hover:underline"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={() => setGroupVehicleKeys([])}
                  className="text-xs text-red-600 hover:underline"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="max-h-64 overflow-y-auto border border-gray-200 rounded-md divide-y divide-gray-100">
              {filteredGroupVehicles.length === 0 ? (
                <div className="p-4 text-center text-xs text-gray-500">
                  No vehicles match your search.
                </div>
              ) : (
                filteredGroupVehicles.map((v) => {
                  const checked = groupVehicleKeys.includes(v.vehicleKey);
                  return (
                    <label
                      key={v.vehicleKey}
                      className={`flex items-center gap-3 px-3 py-2 cursor-pointer text-xs ${
                        checked ? "bg-blue-50/70" : "hover:bg-gray-50"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleGroupVehicle(v.vehicleKey)}
                        className="h-4 w-4 text-blue-600 rounded border-gray-300"
                      />
                      {v.photoUrl && (
                        <img
                          src={v.photoUrl}
                          alt={v.displayName}
                          className="w-7 h-7 rounded-full object-cover border border-gray-300 shrink-0"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <span className="font-semibold text-gray-900">
                          {v.displayName}
                        </span>
                        <span className="ml-2 text-gray-500">
                          {v.vehicleTypeName}
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-gray-400">
                        {v.registration}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
            <button
              type="button"
              onClick={() => setGroupModalOpen(false)}
              className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingGroup}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {savingGroup ? "Saving..." : "Save Group"}
            </button>
          </div>
        </form>
      </Modal>

      {/* Branch User Account Create / Edit Modal */}
      <Modal
        open={accountModalOpen}
        title={
          editingUserId
            ? `Edit Branch Access — ${accBranchName}`
            : "Add Branch User Account"
        }
        onClose={() => setAccountModalOpen(false)}
      >
        <form onSubmit={saveAccount} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-700">
                Branch / Account Name *
              </label>
              <input
                type="text"
                required
                value={accBranchName}
                onChange={(e) => setAccBranchName(e.target.value)}
                placeholder="e.g. Iligan Branch"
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
                placeholder="branch@company.com"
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
                type={showAccPassword ? "text" : "password"}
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
                onClick={() => setShowAccPassword((s) => !s)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-800 px-1.5 py-0.5"
              >
                {showAccPassword ? "Hide" : "Show"}
              </button>
            </div>
          </div>

          {/* Assigned Vehicle Groups */}
          <div className="space-y-2 border-t border-gray-200 pt-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold text-gray-800">
                Assign Vehicle Groups
              </label>
              <button
                type="button"
                onClick={openNewGroup}
                className="text-xs font-medium text-blue-600 hover:underline"
              >
                + Create New Vehicle Group
              </button>
            </div>

            {groups.length === 0 ? (
              <p className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded p-2.5">
                No vehicle groups yet — click <strong>+ Create New Vehicle Group</strong>{" "}
                above, or expand direct vehicle selection below.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto">
                {groups.map((grp) => {
                  const checked = accGroupIds.includes(grp.id);
                  return (
                    <label
                      key={grp.id}
                      className={`flex items-center gap-2.5 p-2.5 rounded-md border text-xs cursor-pointer ${
                        checked
                          ? "bg-blue-50 border-blue-400 text-blue-900"
                          : "bg-white border-gray-200 hover:bg-gray-50"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleAccountGroup(grp.id)}
                        className="h-4 w-4 text-blue-600 rounded border-gray-300"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold truncate">{grp.name}</div>
                        <div className="text-[11px] text-gray-500">
                          {grp.vehicleKeys.length} vehicle(s)
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Optional Direct Individual Vehicles */}
          <div className="border-t border-gray-200 pt-3 space-y-2">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setShowDirectVehicles((s) => !s)}
                className="text-xs font-medium text-gray-700 hover:text-blue-600"
              >
                {showDirectVehicles
                  ? "\u25BC Direct Individual Vehicles (Optional)"
                  : `\u25B6 Add Individual Vehicles Directly (${accVehicleKeys.length} selected)`}
              </button>
              <span className="text-xs font-semibold text-blue-700">
                Total accessible: {previewAssignedVehiclesCount} vehicle(s)
              </span>
            </div>

            {showDirectVehicles && (
              <div className="space-y-2">
                <input
                  type="text"
                  value={accVehicleSearch}
                  onChange={(e) => setAccVehicleSearch(e.target.value)}
                  placeholder="Search vehicles..."
                  className="px-2.5 py-1.5 text-xs border border-gray-300 rounded w-full"
                />
                <div className="max-h-40 overflow-y-auto border border-gray-200 rounded-md divide-y divide-gray-100">
                  {filteredAccountVehicles.map((v) => {
                    const checked = accVehicleKeys.includes(v.vehicleKey);
                    return (
                      <label
                        key={v.vehicleKey}
                        className={`flex items-center gap-2.5 px-3 py-1.5 text-xs cursor-pointer ${
                          checked ? "bg-purple-50/70" : "hover:bg-gray-50"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAccountVehicle(v.vehicleKey)}
                          className="h-4 w-4 text-purple-600 rounded border-gray-300"
                        />
                        <span className="font-medium text-gray-900 flex-1 truncate">
                          {v.displayName}
                        </span>
                        <span className="text-gray-400 font-mono text-[11px]">
                          {v.registration}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Permissions & Status */}
          <div className="border-t border-gray-200 pt-3 space-y-2 text-xs">
            <label className="flex items-center gap-2 text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={accCanEditVehicles}
                onChange={(e) => setAccCanEditVehicles(e.target.checked)}
                className="h-4 w-4 text-blue-600 rounded border-gray-300"
              />
              Allow branch to edit assigned vehicle details (name, type, photo, odometer baseline — deleting vehicles is disabled)
            </label>
            <label className="flex items-center gap-2 text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={accCanMarkServiced}
                onChange={(e) => setAccCanMarkServiced(e.target.checked)}
                className="h-4 w-4 text-emerald-600 rounded border-gray-300"
              />
              Allow this branch account to click &ldquo;Already Done / Already Change Oil&rdquo; on its vehicles
            </label>
            {editingUserId && (
              <label className="flex items-center gap-2 text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={accIsActive}
                  onChange={(e) => setAccIsActive(e.target.checked)}
                  className="h-4 w-4 text-blue-600 rounded border-gray-300"
                />
                Account active (uncheck to suspend login without deleting)
              </label>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
            <button
              type="button"
              onClick={() => setAccountModalOpen(false)}
              className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingAccount}
              className="px-4 py-2 text-sm font-medium text-white bg-emerald-600 rounded-md hover:bg-emerald-700 disabled:opacity-50"
            >
              {savingAccount
                ? "Saving..."
                : editingUserId
                  ? "Save Account"
                  : "Create User Account"}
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
