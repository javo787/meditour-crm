import { BellRing, FileText, KanbanSquare, RotateCcw, Settings, Table2, type LucideIcon } from "lucide-react";

import { isSectionPath } from "@/lib/hidden-sections";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  exact: boolean;
  /** Показывать счётчик «касания на сегодня и просроченные». */
  badge?: "due";
}

export const NAV_ITEMS: NavItem[] = [
  { href: "/dashboard", label: "Воронка", icon: KanbanSquare, exact: true },
  { href: "/dashboard/touches", label: "Касания", icon: BellRing, exact: false, badge: "due" },
  { href: "/dashboard/reactivation", label: "Возврат", icon: RotateCcw, exact: false },
  { href: "/dashboard/leads", label: "Лиды", icon: Table2, exact: false },
  { href: "/dashboard/plans", label: "Планы", icon: FileText, exact: false },
  { href: "/dashboard/settings", label: "Настройки", icon: Settings, exact: false },
];

export function visibleNavItems(hideSettings: boolean, hideSections = false): NavItem[] {
  return NAV_ITEMS.filter(
    (item) => !(hideSections && isSectionPath(item.href)) && !(hideSettings && item.href === "/dashboard/settings"),
  );
}
