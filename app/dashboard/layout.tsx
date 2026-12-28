import { headers } from "next/headers";
import { getServerSession } from "next-auth";

import { ActivityTracker } from "@/components/layout/activity-tracker";
import { AppBadgeSync } from "@/components/layout/app-badge-sync";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { authOptions } from "@/lib/auth";
import { getDueTouchCount } from "@/lib/db";
import { areSectionsHidden } from "@/lib/hidden-sections";
import { isSettingsHidden } from "@/lib/restricted";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Счётчик «касания на сегодня + просроченные» для меню и значка приложения.
  // Без раздела «Касания» счётчик вести некуда: ноль убирает точку в меню и число на значке приложения.
  const hideSections = areSectionsHidden(headers());
  const dueCount = hideSections ? 0 : await getDueTouchCount();

  const session = (await getServerSession(authOptions)) as { role?: string } | null;
  const hideSettings = isSettingsHidden(headers(), session?.role);

  return (
    <div className="flex h-screen h-dvh overflow-hidden bg-background">
      <Sidebar dueCount={dueCount} hideSettings={hideSettings} hideSections={hideSections} />
      <div className="flex flex-1 flex-col overflow-hidden">
        {session?.role === "partner" && <ActivityTracker />}
        <Topbar dueCount={dueCount} hideSettings={hideSettings} hideSections={hideSections} />
        <main className="flex-1 overflow-hidden">{children}</main>
      </div>
      <AppBadgeSync count={dueCount} />
    </div>
  );
}
