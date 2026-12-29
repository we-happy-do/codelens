"use client";

import { useState } from "react";
import { AppShell } from "@/components/AppShell";
import { DiagnoseWorkbench } from "@/components/DiagnoseWorkbench";

export default function HomePage() {
  const [sessionEpoch, setSessionEpoch] = useState(0);

  return (
    <AppShell
      activeNav="diagnose"
      title="问题定位"
      onBeforeLogout={() => setSessionEpoch((n) => n + 1)}
    >
      <DiagnoseWorkbench key={sessionEpoch} />
    </AppShell>
  );
}
