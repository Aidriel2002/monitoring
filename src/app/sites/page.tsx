"use client";

import { useEffect, useState, useMemo } from "react";
import { useRouter } from "next/navigation";
import { authFetch } from "@/lib/auth-fetch";
import Modal from "@/components/Modal";

interface Device {
  serialNumber: string;
  productClass: string;
  commonType: string;
  onlineStatus: string;
  aliasName: string;
  name: string;
  localIp: string;
  cpeIp: string;
  groupName: string;
  lastOnline: number;
  credentialName?: string;
}

interface Project {
  groupId: number;
  name: string;
  type: string;
  description: string;
  businessType: string;
  credentialId?: string;
  credentialName?: string;
  province?: string;
  devices: Device[];
  onlineCount: number;
  offlineCount: number;
  totalCount: number;
  /** Server-side outage start — used when device history is unavailable. */
  oldestOffline?: number;
}

interface ProjectGroupSummary {
  groupKey: string;
  name: string;
  sites: Project[];
  totalSites: number;
  offlineSites: number;
  onlineSites: number;
  totalDevices: number;
  onlineDevices: number;
  offlineDevices: number;
  worstOfflineAt: number;
}

function getGMT8Time(): string {
  return (
    new Date().toLocaleString("en-US", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }) + " GMT+8"
  );
}

function formatDowntime(lastOnline: number): string {
  if (!lastOnline) return "Unknown";
  const ms = Date.now() - lastOnline;
  if (ms < 0) return "Just now";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h ago`;
  if (hours > 0) return `${hours}h ${minutes % 60}m ago`;
  if (minutes > 0) return `${minutes}m ago`;
  return `${seconds}s ago`;
}

function offlineDays(lastOnline: number): number {
  if (!lastOnline) return 0;
  const ms = Date.now() - lastOnline;
  if (ms <= 0) return 0;
  return Math.floor(ms / 86_400_000);
}

function formatOfflineDays(lastOnline: number): string {
  if (!lastOnline) return "Unknown";
  const days = offlineDays(lastOnline);
  if (days > 0) return `${days} ${days === 1 ? "day" : "days"} offline`;
  return formatDowntime(lastOnline);
}

function formatLastSeen(lastOnline: number): string {
  if (!lastOnline) return "";
  return (
    new Date(lastOnline).toLocaleString("en-US", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " GMT+8"
  );
}

function getSiteOldestOffline(site: Project): number {
  const times = (site.devices || [])
    .filter((d) => d.onlineStatus !== "ON" && d.lastOnline > 0)
    .map((d) => d.lastOnline);
  if (times.length > 0) return Math.min(...times);
  return site.oldestOffline || 0;
}

function sortSitesByOutage(list: Project[]): Project[] {
  return [...list].sort((a, b) => {
    const aOff = a.offlineCount > 0;
    const bOff = b.offlineCount > 0;
    if (aOff !== bOff) return aOff ? -1 : 1;
    if (!aOff && !bOff) return a.name.localeCompare(b.name);
    const aOldest = getSiteOldestOffline(a);
    const bOldest = getSiteOldestOffline(b);
    const aDays = offlineDays(aOldest);
    const bDays = offlineDays(bOldest);
    if (aDays !== bDays) return bDays - aDays;
    if (!aOldest && !bOldest) return a.name.localeCompare(b.name);
    if (!aOldest) return 1;
    if (!bOldest) return -1;
    return aOldest - bOldest;
  });
}

export default function SitesPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentTime, setCurrentTime] = useState("");
  const [filter, setFilter] = useState<"all" | "offline" | "online">("all");
  const [search, setSearch] = useState("");
  const [authExpired, setAuthExpired] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);

  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);
  const [modalFilter, setModalFilter] = useState<"all" | "offline" | "online">("all");
  const [modalSearch, setModalSearch] = useState("");

  const router = useRouter();

  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(getGMT8Time()), 1000);
    setCurrentTime(getGMT8Time());
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    async function load() {
      try {
        const res = await authFetch("/api/dashboard");
        if (res.status === 403) {
          router.replace("/cartrack");
          return;
        }
        if (res.status === 401) {
          setAuthExpired(true);
          return;
        }
        const data = await res.json();
        setProjects(data.projects || []);
        if (data.access?.role === "admin") {
          setIsAdmin(true);
        }
      } catch {
        console.error("Failed to load sites");
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [router]);

  const projectGroups = useMemo<ProjectGroupSummary[]>(() => {
    const byName = new Map<string, Project[]>();
    for (const p of projects) {
      const name = (p.credentialName || "").trim() || "Other Projects";
      const list = byName.get(name) || [];
      list.push(p);
      byName.set(name, list);
    }

    const groups: ProjectGroupSummary[] = [];
    for (const [name, rawSites] of byName) {
      const sites = sortSitesByOutage(rawSites);
      let offlineSites = 0;
      let totalDevices = 0;
      let onlineDevices = 0;
      let offlineDevices = 0;
      let worstOfflineAt = 0;

      for (const s of sites) {
        if (s.offlineCount > 0) {
          offlineSites += 1;
          const oldest = getSiteOldestOffline(s);
          if (oldest > 0 && (!worstOfflineAt || oldest < worstOfflineAt)) {
            worstOfflineAt = oldest;
          }
        }
        totalDevices += s.totalCount;
        onlineDevices += s.onlineCount;
        offlineDevices += s.offlineCount;
      }

      groups.push({
        groupKey: name,
        name,
        sites,
        totalSites: sites.length,
        offlineSites,
        onlineSites: sites.length - offlineSites,
        totalDevices,
        onlineDevices,
        offlineDevices,
        worstOfflineAt,
      });
    }

    return groups.sort(
      (a, b) =>
        b.offlineSites - a.offlineSites || a.name.localeCompare(b.name)
    );
  }, [projects]);

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projectGroups.filter((g) => {
      if (filter === "offline" && g.offlineSites === 0) return false;
      if (filter === "online" && g.offlineSites > 0) return false;
      if (!q) return true;
      if (g.name.toLowerCase().includes(q)) return true;
      return g.sites.some(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          (s.province || "").toLowerCase().includes(q) ||
          String(s.groupId).includes(q)
      );
    });
  }, [projectGroups, filter, search]);

  const activeGroup = useMemo(
    () =>
      selectedGroupKey
        ? projectGroups.find((g) => g.groupKey === selectedGroupKey) || null
        : null,
    [projectGroups, selectedGroupKey]
  );

  const modalSites = useMemo(() => {
    if (!activeGroup) return [];
    const q = modalSearch.trim().toLowerCase();
    return activeGroup.sites.filter((s) => {
      if (modalFilter === "offline" && s.offlineCount === 0) return false;
      if (modalFilter === "online" && s.offlineCount > 0) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        (s.province || "").toLowerCase().includes(q) ||
        String(s.groupId).includes(q) ||
        s.type.toLowerCase().includes(q)
      );
    });
  }, [activeGroup, modalFilter, modalSearch]);

  function openProjectModal(group: ProjectGroupSummary) {
    setSelectedGroupKey(group.groupKey);
    const q = search.trim();
    // If user searched for a specific site rather than the project name itself, pre-fill the modal search.
    const matchedSiteOnly =
      q &&
      !group.name.toLowerCase().includes(q.toLowerCase()) &&
      group.sites.some((s) => s.name.toLowerCase().includes(q.toLowerCase()));
    setModalSearch(matchedSiteOnly ? q : "");
    setModalFilter(filter === "offline" ? "offline" : "all");
  }

  const totalOfflineSites = projects.filter((p) => p.offlineCount > 0).length;
  const groupsWithOffline = projectGroups.filter((g) => g.offlineSites > 0).length;
  const groupsAllOnline = projectGroups.length - groupsWithOffline;

  return (
    <div className="min-h-screen w-full bg-[#F4F5F7] text-slate-900 p-5 lg:p-6">
      <div className="max-w-7xl mx-auto">
        <header className="mb-6 flex flex-wrap justify-between items-center gap-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => router.push("/dashboard")}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
            >
              &larr; Dashboard
            </button>
            {isAdmin && (
              <button
                onClick={() => router.push("/cartrack")}
                className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-400 rounded-md hover:bg-blue-50"
              >
                Cartrack Fleet
              </button>
            )}
            <div>
              <h1 className="text-xl font-semibold text-slate-900">
                All Projects &amp; Sites
              </h1>
              <p className="text-xs text-slate-500">
                {projectGroups.length} project group(s) · {projects.length} total sites · {totalOfflineSites} offline
              </p>
            </div>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-600 bg-white border border-slate-200 rounded px-2.5 py-1">
            {currentTime}
          </span>
        </header>

        {authExpired && (
          <div className="mb-4 bg-red-50 border border-red-200 rounded-lg p-4 flex items-center justify-between">
            <p className="text-red-800 text-sm font-medium">
              Your session has expired. You stay signed in until you log out.
            </p>
            <button
              onClick={() => router.push("/login")}
              className="px-4 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-400 rounded-md hover:bg-red-50 shrink-0 ml-4"
            >
              Log in again
            </button>
          </div>
        )}

        <div className="mb-5 flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            placeholder="Search project groups, sites, or provinces..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="flex-1 px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-400"
          />
          <div className="flex gap-2 flex-wrap">
            <button
              onClick={() => setFilter("all")}
              className={`px-3 py-2 text-xs font-medium rounded-md border ${
                filter === "all"
                  ? "bg-slate-900 text-white border-slate-900"
                  : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"
              }`}
            >
              All Projects ({projectGroups.length})
            </button>
            <button
              onClick={() => setFilter("offline")}
              className={`px-3 py-2 text-xs font-medium rounded-md border ${
                filter === "offline"
                  ? "bg-red-600 text-white border-red-600"
                  : "bg-white text-slate-600 border-slate-300 hover:border-red-300 hover:text-red-600"
              }`}
            >
              With Offline ({groupsWithOffline})
            </button>
            <button
              onClick={() => setFilter("online")}
              className={`px-3 py-2 text-xs font-medium rounded-md border ${
                filter === "online"
                  ? "bg-emerald-600 text-white border-emerald-600"
                  : "bg-white text-slate-600 border-slate-300 hover:border-emerald-300 hover:text-emerald-700"
              }`}
            >
              All Online ({groupsAllOnline})
            </button>
          </div>
        </div>

        {loading ? (
          <div className="bg-white rounded-lg border border-slate-200 p-12 text-center text-sm text-slate-500">
            Loading project groups...
          </div>
        ) : filteredGroups.length === 0 ? (
          <div className="bg-white rounded-lg border border-slate-200 p-12 text-center text-sm text-slate-500">
            No project groups found
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredGroups.map((group) => {
              const siteOnlinePct =
                group.totalSites > 0
                  ? Math.round((group.onlineSites / group.totalSites) * 100)
                  : 0;
              const deviceOnlinePct =
                group.totalDevices > 0
                  ? Math.round((group.onlineDevices / group.totalDevices) * 100)
                  : 0;
              const hasOffline = group.offlineSites > 0;

              return (
                <button
                  key={group.groupKey}
                  type="button"
                  onClick={() => openProjectModal(group)}
                  className={`text-left bg-white rounded-lg border p-4 shadow-2xs transition-all hover:shadow-md hover:-translate-y-0.5 focus:outline-none focus:ring-2 focus:ring-slate-400 flex flex-col justify-between gap-4 ${
                    hasOffline
                      ? "border-slate-200 border-l-4 border-l-red-500"
                      : "border-slate-200 border-l-4 border-l-emerald-500"
                  }`}
                >
                  <div className="space-y-3 w-full">
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="text-sm font-semibold text-slate-900 leading-snug break-words">
                        {group.name}
                      </h2>
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded text-[11px] font-semibold ${
                          hasOffline
                            ? "bg-red-50 text-red-700 border border-red-200"
                            : "bg-emerald-50 text-emerald-700 border border-emerald-200"
                        }`}
                      >
                        {hasOffline
                          ? `${group.offlineSites} offline`
                          : "All Online"}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 bg-slate-50 rounded-md p-2.5 border border-slate-100 text-center">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-slate-500">
                          Sites
                        </p>
                        <p className="text-sm font-mono tabular-nums font-semibold text-slate-900">
                          {group.totalSites}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-slate-500">
                          Online
                        </p>
                        <p className="text-sm font-mono tabular-nums font-semibold text-emerald-600">
                          {group.onlineSites}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-slate-500">
                          Offline
                        </p>
                        <p
                          className={`text-sm font-mono tabular-nums font-semibold ${
                            hasOffline ? "text-red-600" : "text-slate-400"
                          }`}
                        >
                          {group.offlineSites}
                        </p>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] text-slate-500">
                        <span>
                          Devices:{" "}
                          <strong className="text-emerald-700 font-mono">
                            {group.onlineDevices}
                          </strong>{" "}
                          on ·{" "}
                          <strong
                            className={`font-mono ${
                              group.offlineDevices > 0
                                ? "text-red-600"
                                : "text-slate-500"
                            }`}
                          >
                            {group.offlineDevices}
                          </strong>{" "}
                          off
                        </span>
                        <span className="font-mono tabular-nums text-slate-600">
                          {deviceOnlinePct}% up
                        </span>
                      </div>
                      <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                        <div
                          className={`h-full rounded-full ${
                            hasOffline ? "bg-emerald-500" : "bg-emerald-600"
                          }`}
                          style={{ width: `${siteOnlinePct}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2 w-full text-[11px]">
                    {hasOffline && group.worstOfflineAt > 0 ? (
                      <span className="text-orange-700 font-medium truncate">
                        Longest: {formatOfflineDays(group.worstOfflineAt)}
                      </span>
                    ) : (
                      <span className="text-slate-400">
                        All systems reachable
                      </span>
                    )}
                    <span className="text-blue-600 font-medium shrink-0">
                      View list &rarr;
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        wide
        open={activeGroup !== null}
        title={
          activeGroup
            ? `${activeGroup.name} (${activeGroup.totalSites} sites)`
            : ""
        }
        onClose={() => setSelectedGroupKey(null)}
      >
        {activeGroup && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-md px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-4">
                <span>
                  Sites:{" "}
                  <strong className="font-mono text-slate-900">
                    {activeGroup.onlineSites}/{activeGroup.totalSites}
                  </strong>{" "}
                  online
                </span>
                <span>
                  Devices:{" "}
                  <strong className="font-mono text-emerald-700">
                    {activeGroup.onlineDevices}
                  </strong>{" "}
                  on ·{" "}
                  <strong className="font-mono text-red-600">
                    {activeGroup.offlineDevices}
                  </strong>{" "}
                  off
                </span>
              </div>
              {activeGroup.worstOfflineAt > 0 && activeGroup.offlineSites > 0 && (
                <span className="text-orange-700 font-medium">
                  Longest offline: {formatOfflineDays(activeGroup.worstOfflineAt)}
                </span>
              )}
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                placeholder="Filter sites in this project..."
                value={modalSearch}
                onChange={(e) => setModalSearch(e.target.value)}
                className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-slate-400"
              />
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => setModalFilter("all")}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded border ${
                    modalFilter === "all"
                      ? "bg-slate-900 text-white border-slate-900"
                      : "bg-white text-slate-600 border-slate-300 hover:bg-slate-50"
                  }`}
                >
                  All ({activeGroup.totalSites})
                </button>
                <button
                  type="button"
                  onClick={() => setModalFilter("offline")}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded border ${
                    modalFilter === "offline"
                      ? "bg-red-600 text-white border-red-600"
                      : "bg-white text-slate-600 border-slate-300 hover:text-red-600"
                  }`}
                >
                  Offline ({activeGroup.offlineSites})
                </button>
                <button
                  type="button"
                  onClick={() => setModalFilter("online")}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded border ${
                    modalFilter === "online"
                      ? "bg-emerald-600 text-white border-emerald-600"
                      : "bg-white text-slate-600 border-slate-300 hover:text-emerald-700"
                  }`}
                >
                  Online ({activeGroup.onlineSites})
                </button>
              </div>
            </div>

            <div className="border border-slate-200 rounded-md divide-y divide-slate-100 max-h-[58vh] overflow-y-auto list-scroll">
              {modalSites.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500">
                  No matching sites in this project.
                </div>
              ) : (
                modalSites.map((site) => {
                  const oldest = getSiteOldestOffline(site);
                  const isOffline = site.offlineCount > 0;
                  const offlineDevs = (site.devices || []).filter(
                    (d) => d.onlineStatus !== "ON"
                  );

                  return (
                    <div
                      key={`${site.credentialId}-${site.groupId}`}
                      className={`p-3.5 transition-colors ${
                        isOffline
                          ? "border-l-2 border-l-red-500 bg-red-50/20"
                          : "hover:bg-slate-50/70"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-xs font-semibold text-slate-900">
                              {site.name}
                            </h3>
                            {site.province && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px]">
                                {site.province}
                              </span>
                            )}
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px] font-mono">
                              {site.type} · #{site.groupId}
                            </span>
                          </div>
                          {isOffline && oldest > 0 && (
                            <p className="text-[11px] text-orange-700 font-medium mt-1">
                              Offline: {formatOfflineDays(oldest)}{" "}
                              <span className="text-slate-500 font-normal">
                                (since {formatLastSeen(oldest)})
                              </span>
                            </p>
                          )}
                          {isOffline && offlineDevs.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {offlineDevs.slice(0, 6).map((d) => (
                                <span
                                  key={d.serialNumber}
                                  className="px-1.5 py-0.5 rounded bg-red-100/80 text-red-800 text-[10px] font-mono"
                                >
                                  {d.aliasName || d.name || d.serialNumber}
                                </span>
                              ))}
                              {offlineDevs.length > 6 && (
                                <span className="text-[10px] text-slate-500 self-center">
                                  +{offlineDevs.length - 6} more
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="shrink-0 text-right">
                          <p className="text-xs font-mono tabular-nums font-medium text-emerald-600">
                            {site.onlineCount} on
                          </p>
                          <p
                            className={`text-xs font-mono tabular-nums font-medium ${
                              isOffline ? "text-red-600" : "text-slate-400"
                            }`}
                          >
                            {site.offlineCount} off
                          </p>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
