"use client";

import { AdminBackendsPanel } from "@/components/AdminBackendsPanel";
import { AppShell } from "@/components/AppShell";

export default function AdminBackendsPage() {
  return (
    <AppShell activeNav="backends" title="后端状态" requireAdmin>
      <AdminBackendsPanel />
    </AppShell>
  );
}
