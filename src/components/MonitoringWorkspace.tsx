"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import DashboardView from "@/components/DashboardView";
import CartrackView from "@/components/CartrackView";

export default function MonitoringWorkspace() {
  const pathname = usePathname();
  const isCartrack = pathname === "/cartrack" || pathname?.startsWith("/cartrack/");
  const isDashboard = !isCartrack;
  const [cartrackBadgeCount, setCartrackBadgeCount] = useState(0);

  return (
    <>
      <div className={isDashboard ? "contents" : "hidden"} aria-hidden={!isDashboard}>
        <DashboardView isActive={isDashboard} cartrackBadgeCount={cartrackBadgeCount} />
      </div>
      <div className={isCartrack ? "contents" : "hidden"} aria-hidden={!isCartrack}>
        <CartrackView isActive={isCartrack} onAlertCountChange={setCartrackBadgeCount} />
      </div>
    </>
  );
}
