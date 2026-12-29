"use client";

import { AdminProjectsPanel } from "@/components/AdminProjectsPanel";
import { AppShell } from "@/components/AppShell";

export default function AdminProjectsPage() {
  return (
    <AppShell activeNav="projects" title="项目授权" requireAdmin>
      <AdminProjectsPanel />
    </AppShell>
  );
}
