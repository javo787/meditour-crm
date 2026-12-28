"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";
import { BrandMark } from "@/components/layout/brand-mark";
import { NavBadge } from "@/components/layout/nav-badge";
import { visibleNavItems } from "@/components/layout/nav-items";

export function Sidebar({
  dueCount = 0,
  hideSettings = false,
  hideSections = false,
}: {
  dueCount?: number;
  hideSettings?: boolean;
  hideSections?: boolean;
}) {
  const pathname = usePathname();

  return (
    <aside
      id="app-sidebar"
      className="hidden w-60 shrink-0 flex-col border-r border-border bg-card transition-[width] duration-200 motion-reduce:transition-none md:flex sidebar-collapsed:w-16"
    >
      <div className="flex h-14 items-center gap-2 border-b border-border px-5 sidebar-collapsed:justify-center sidebar-collapsed:px-0">
        <BrandMark size={30} />
        <span className="text-sm font-semibold tracking-tight sidebar-collapsed:hidden">Meditur CRM</span>
      </div>
      <nav className="flex flex-1 flex-col gap-1 p-3">
        {visibleNavItems(hideSettings, hideSections).map((item) => {
          const active = item.exact
            ? pathname === item.href
            : pathname.startsWith(item.href);
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              title={item.label}
              aria-current={active ? "page" : undefined}
              className={cn(
                "relative flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors sidebar-collapsed:justify-center sidebar-collapsed:px-0 sidebar-collapsed:py-2.5",
                active
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-secondary hover:text-foreground"
              )}
            >
              <Icon className="h-4 w-4 shrink-0 sidebar-collapsed:h-5 sidebar-collapsed:w-5" />
              {/* В узкой колонке подпись остаётся для скринридеров и подсказки при наведении. */}
              <span className="sidebar-collapsed:sr-only">{item.label}</span>
              {item.badge === "due" && (
                <NavBadge
                  count={dueCount}
                  className="sidebar-collapsed:absolute sidebar-collapsed:right-1 sidebar-collapsed:top-0.5 sidebar-collapsed:ml-0 sidebar-collapsed:min-w-[1rem] sidebar-collapsed:px-1 sidebar-collapsed:text-[10px] sidebar-collapsed:leading-4"
                />
              )}
            </Link>
          );
        })}
      </nav>
      <div className="border-t border-border p-3 text-xs text-muted-foreground sidebar-collapsed:hidden">
        Координация лечения за рубежом
      </div>
    </aside>
  );
}
