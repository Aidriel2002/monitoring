"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { authFetch } from "@/lib/auth-fetch";
import DashboardView from "@/components/DashboardView";
import CartrackView from "@/components/CartrackView";

export default function MonitoringWorkspace() {
  const pathname = usePathname();
  const router = useRouter();
  const isCartrack =
    pathname === "/cartrack" || pathname?.startsWith("/cartrack/");
  const isDashboard = !isCartrack;
  const [cartrackBadgeCount, setCartrackBadgeCount] = useState(0);
  const [role, setRole] = useState<"admin" | "branch" | null>(null);
  const [visitedDashboard, setVisitedDashboard] = useState(isDashboard);
  const [visitedCartrack, setVisitedCartrack] = useState(isCartrack);

  useEffect(() => {
    if (isCartrack) setVisitedCartrack(true);
    else setVisitedDashboard(true);
  }, [isCartrack]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/auth/session", { cache: "no-store" });
        if (!res.ok) {
          if (!cancelled) setRole("admin");
          return;
        }
        const data = await res.json();
        const resolvedRole = data?.user?.role === "branch" ? "branch" : "admin";
        if (!cancelled) setRole(resolvedRole);
      } catch {
        if (!cancelled) setRole("admin");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (role === "branch" && isDashboard) {
      setVisitedCartrack(true);
      router.replace("/cartrack");
    }
  }, [role, isDashboard, router]);

  // While only Monitoring has been opened (e.g. a wall-mounted Smart TV),
  // fetch only the tiny Cartrack alert count every 2 min instead of mounting
  // a hidden second Leaflet map and tile cache in TV memory.
  useEffect(() => {
    if (visitedCartrack || role !== "admin") return;
    let cancelled = false;

    const loadSummary = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const res = await authFetch("/api/cartrack/vehicles?summary=1", {
          cache: "no-store",
        });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && typeof data.alertCount === "number") {
          setCartrackBadgeCount(data.alertCount);
        }
      } catch {
        // ignore transient network errors
      }
    };

    void loadSummary();
    const id = window.setInterval(() => void loadSummary(), 120_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [visitedCartrack, role]);

  const canRenderDashboard = role === "admin" && visitedDashboard;
  const showDashboard = canRenderDashboard && isDashboard;
  const canRenderCartrack = visitedCartrack || role === "branch";
  const showCartrack = isCartrack || role === "branch";

  return (
    <>
      {canRenderDashboard && (
        <div
          className={showDashboard ? "contents" : "hidden"}
          aria-hidden={!showDashboard}
        >
          <DashboardView
            isActive={showDashboard}
            cartrackBadgeCount={cartrackBadgeCount}
          />
        </div>
      )}
      {canRenderCartrack && (
        <div
          className={showCartrack ? "contents" : "hidden"}
          aria-hidden={!showCartrack}
        >
          <CartrackView
            isActive={showCartrack}
            onAlertCountChange={setCartrackBadgeCount}
          />
        </div>
      )}
    </>
  );
}
