"use client";

import { useEffect, useState } from "react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";

import {
  applySidebarState,
  currentSidebarState,
  saveSidebarState,
  type SidebarState,
} from "@/lib/sidebar-pref";

/** Кнопка «свернуть / развернуть левое меню» в шапке. На телефоне меню выезжает отдельно (MobileNav). */
export function SidebarToggle() {
  // До монтирования состояние берётся с сервера как «развёрнуто»; реальное уже стоит на <html> (см. SIDEBAR_INIT_SCRIPT).
  const [state, setState] = useState<SidebarState>("expanded");
  useEffect(() => setState(currentSidebarState()), []);

  function toggle() {
    const next: SidebarState = state === "expanded" ? "collapsed" : "expanded";
    applySidebarState(next);
    try {
      saveSidebarState(next, window.localStorage);
    } catch {
      /* хранилище недоступно: выбор действует до перезагрузки */
    }
    setState(next);
  }

  const expanded = state === "expanded";
  const Icon = expanded ? PanelLeftClose : PanelLeftOpen;
  const label = expanded ? "Свернуть меню" : "Развернуть меню";

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      aria-expanded={expanded}
      aria-controls="app-sidebar"
      title={label}
      className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
    >
      <Icon className="h-5 w-5" aria-hidden />
    </button>
  );
}
