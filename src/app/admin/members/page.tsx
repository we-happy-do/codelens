"use client";

import { AdminMembersPanel } from "@/components/AdminMembersPanel";
import { AppShell } from "@/components/AppShell";

export default function AdminMembersPage() {
  return (
    <AppShell activeNav="members" title="成员管理" requireAdmin>
      <AdminMembersPanel />
    </AppShell>
  );
}
