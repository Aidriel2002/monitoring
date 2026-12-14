"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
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
      router.replace("/cartrack");
    }
  }, [role, isDashboard, router]);

  // Wait briefly on /dashboard until role resolves so branch accounts never trigger admin polling.
  const canRenderDashboard = role === "admin";
  const showDashboard = canRenderDashboard && isDashboard;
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
      <div
        className={showCartrack ? "contents" : "hidden"}
        aria-hidden={!showCartrack}
      >
        <CartrackView
          isActive={showCartrack}
          onAlertCountChange={setCartrackBadgeCount}
        />
      </div>
    </>
  );
}
