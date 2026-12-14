import type { ReactNode } from "react";
import MonitoringWorkspace from "@/components/MonitoringWorkspace";

export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <MonitoringWorkspace />
    </>
  );
}
