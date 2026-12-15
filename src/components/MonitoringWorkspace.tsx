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
  const [role, setRole] = useState<"admin" | "branch" | "monitoring" | null>(
    null
  );
  const [sessionAccountName, setSessionAccountName] = useState<string | null>(
    null
  );
  const [sessionEmail, setSessionEmail] = useState<string>("");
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
        const res = await authFetch("/api/auth/session", { cache: "no-store" });
        if (!res.ok) {
          if (!cancelled) setRole("monitoring");
          return;
        }
        const data = await res.json();
        const r = data?.user?.role;
        const resolvedRole =
          r === "branch"
            ? "branch"
            : r === "monitoring"
              ? "monitoring"
              : "admin";
        if (!cancelled) {
          setRole(resolvedRole);
          setSessionAccountName(
            typeof data?.user?.branchName === "string"
              ? data.user.branchName
              : null
          );
          setSessionEmail(
            typeof data?.user?.email === "string" ? data.user.email : ""
          );
        }
      } catch {
        if (!cancelled) setRole("monitoring");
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
    } else if (role === "monitoring" && isCartrack) {
      setVisitedDashboard(true);
      router.replace("/dashboard");
    }
  }, [role, isDashboard, isCartrack, router]);

  // While only Monitoring has been opened (e.g. a wall-mounted Smart TV),
  // fetch only the tiny Cartrack alert count every 2 min for admins.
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
    const id = window.setInterval(() => void loadSummary(), 300_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [visitedCartrack, role]);

  const canRenderDashboard =
    (role === "admin" || role === "monitoring") && visitedDashboard;
  const showDashboard =
    canRenderDashboard && (isDashboard || role === "monitoring");
  const canRenderCartrack =
    (role === "admin" || role === "branch") &&
    (visitedCartrack || role === "branch");
  const showCartrack =
    canRenderCartrack && (isCartrack || role === "branch");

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
            initialAccess={
              role === "monitoring" || role === "admin"
                ? {
                    role,
                    accountName: sessionAccountName,
                    email: sessionEmail,
                    allowedProjectCount: null,
                  }
                : null
            }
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
