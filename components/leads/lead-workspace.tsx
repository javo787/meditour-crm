"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { FileText, FolderOpen, LayoutDashboard, MessageSquare, PanelRightClose, PanelRightOpen, type LucideIcon } from "lucide-react";

import {
  LEAD_TAB_IDS,
  RAIL_ATTRIBUTE,
  RAIL_STORAGE_KEY,
  hashForTab,
  nextTabByKey,
  parseRailState,
  resolveLeadHash,
  type LeadTab,
  type RailState,
} from "@/lib/lead-workspace";
import { cn } from "@/lib/utils";

export interface TabBadge {
  /** Число рядом с названием вкладки (сообщений, документов, чего не хватает). */
  count?: number;
  /** Цвет: нейтральный по умолчанию, «warn» для неполных данных, «alert» для срочного. */
  tone?: "neutral" | "warn" | "alert";
  /** Точка без числа: «есть что-то срочное». */
  dot?: boolean;
  /** Подпись для скринридера и подсказки. */
  label: string;
}

const TABS: Record<LeadTab, { label: string; icon: LucideIcon }> = {
  overview: { label: "Обзор", icon: LayoutDashboard },
  chat: { label: "Переписка", icon: MessageSquare },
  documents: { label: "Документы", icon: FolderOpen },
  request: { label: "Запрос врачам", icon: FileText },
};

const BADGE_TONES: Record<NonNullable<TabBadge["tone"]>, string> = {
  neutral: "bg-secondary text-muted-foreground",
  warn: "bg-amber-100 text-amber-800",
  alert: "bg-destructive text-destructive-foreground",
};

function currentRailState(): RailState {
  return document.documentElement.getAttribute(RAIL_ATTRIBUTE) === "closed" ? "closed" : "open";
}

/**
 * Карточка лида по вкладкам вместо одной длинной ленты. Все вкладки остаются в странице (скрыты, а не
 * убраны), поэтому набранный текст, загрузка документов и ответы ИИ не теряются при переключении.
 * Справа на широком экране закреплена панель «этап, метки, заметки»; её можно скрыть.
 */
export function LeadWorkspace({
  panels,
  rail,
  badges = {},
}: {
  panels: Record<LeadTab, ReactNode>;
  rail: ReactNode;
  badges?: Partial<Record<LeadTab, TabBadge>>;
}) {
  const [active, setActive] = useState<LeadTab>("overview");
  const [anchor, setAnchor] = useState<string | null>(null);
  const [railState, setRailState] = useState<RailState>("open");
  const rootRef = useRef<HTMLDivElement>(null);

  // Ссылка с хэшем (#call из «Касаний», #completeness из подсказки) открывает нужную вкладку.
  useEffect(() => {
    function applyHash() {
      const target = resolveLeadHash(window.location.hash);
      if (!target) return;
      setActive(target.tab);
      setAnchor(target.anchor ?? null);
    }
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  // К блоку прокручиваем после того, как его вкладка стала видимой.
  useEffect(() => {
    if (!anchor) return;
    document.getElementById(anchor)?.scrollIntoView?.({ block: "start" });
    setAnchor(null);
  }, [anchor, active]);

  useEffect(() => setRailState(currentRailState()), []);

  function selectTab(tab: LeadTab, focus = false) {
    setActive(tab);
    setAnchor(null);
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hashForTab(tab)}`);
    } catch {
      /* адресная строка останется прежней: вкладка всё равно переключится */
    }
    // Новая вкладка начинается сверху, а не с места, где прокрутили предыдущую.
    rootRef.current?.closest<HTMLElement>("[data-lead-scroll]")?.scrollTo?.({ top: 0 });
    if (focus) document.getElementById(`lead-tab-${tab}`)?.focus();
  }

  function handleTabKey(e: KeyboardEvent<HTMLButtonElement>, tab: LeadTab) {
    const next = nextTabByKey(tab, e.key);
    if (!next) return;
    e.preventDefault();
    selectTab(next, true);
  }

  function toggleRail() {
    const next: RailState = railState === "open" ? "closed" : "open";
    if (next === "closed") document.documentElement.setAttribute(RAIL_ATTRIBUTE, "closed");
    else document.documentElement.removeAttribute(RAIL_ATTRIBUTE);
    try {
      window.localStorage.setItem(RAIL_STORAGE_KEY, next);
    } catch {
      /* выбор действует до перезагрузки */
    }
    setRailState(parseRailState(next));
  }

  const railOpen = railState === "open";
  const RailIcon = railOpen ? PanelRightClose : PanelRightOpen;

  return (
    <div ref={rootRef} className="flex flex-col gap-4">
      <div className="sticky top-0 z-20 -mx-4 border-b border-border bg-background/95 px-4 backdrop-blur sm:-mx-5 sm:px-5">
        <div className="flex items-center gap-2">
          <div
            role="tablist"
            aria-label="Разделы карточки лида"
            className="thin-scrollbar -mb-px flex min-w-0 flex-1 gap-1 overflow-x-auto"
          >
            {LEAD_TAB_IDS.map((id) => {
              const { label, icon: Icon } = TABS[id];
              const selected = active === id;
              const badge = badges[id];
              return (
                <button
                  key={id}
                  id={`lead-tab-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`lead-panel-${id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => selectTab(id)}
                  onKeyDown={(e) => handleTabKey(e, id)}
                  className={cn(
                    "flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selected
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Icon className="h-4 w-4" aria-hidden />
                  {label}
                  {badge?.count !== undefined && (
                    <span
                      title={badge.label}
                      className={cn(
                        "min-w-[1.25rem] rounded-full px-1.5 text-center text-[11px] font-semibold leading-5 tabular-nums",
                        BADGE_TONES[badge.tone ?? "neutral"]
                      )}
                    >
                      {badge.count}
                      <span className="sr-only"> {badge.label}</span>
                    </span>
                  )}
                  {badge?.dot && badge.count === undefined && (
                    <span title={badge.label} className={cn("h-2 w-2 rounded-full", badge.tone === "warn" ? "bg-amber-500" : "bg-destructive")}>
                      <span className="sr-only">{badge.label}</span>
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={toggleRail}
            aria-pressed={!railOpen}
            title={railOpen ? "Скрыть правую панель" : "Показать правую панель"}
            className="hidden h-9 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:flex"
          >
            <RailIcon className="h-4 w-4" aria-hidden />
            {railOpen ? "Скрыть панель" : "Показать панель"}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] rail-closed:lg:grid-cols-1">
        <div className="min-w-0">
          {LEAD_TAB_IDS.map((id) => (
            <div
              key={id}
              id={`lead-panel-${id}`}
              role="tabpanel"
              aria-labelledby={`lead-tab-${id}`}
              className={cn("flex flex-col gap-4", active !== id && "hidden")}
            >
              {panels[id]}
            </div>
          ))}
        </div>

        {/* Узкий экран: панель идёт под «Обзором» и не мешает остальным вкладкам. Широкий: закреплена справа. */}
        <aside
          aria-label="Этап, метки и заметки"
          className={cn(
            "thin-scrollbar flex flex-col gap-4 lg:sticky lg:top-16 lg:max-h-[calc(100dvh-8.5rem)] lg:overflow-y-auto lg:p-0.5 lg:-m-0.5 rail-closed:lg:hidden",
            active !== "overview" && "max-lg:hidden"
          )}
        >
          {rail}
        </aside>
      </div>
    </div>
  );
}
