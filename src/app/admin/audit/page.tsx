"use client";

import { AdminAuditPanel } from "@/components/AdminAuditPanel";
import { AppShell } from "@/components/AppShell";

export default function AdminAuditPage() {
  return (
    <AppShell activeNav="audit" title="审计日志" requireAdmin>
      <AdminAuditPanel />
    </AppShell>
  );
}
