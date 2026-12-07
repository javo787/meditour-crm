import Link from "next/link";
import { ArrowLeft } from "lucide-react";

import { PhoneLink } from "@/components/leads/phone-link";
import { WaitingBadge } from "@/components/leads/waiting-badge";
import { leadInitials } from "@/lib/lead-workspace";
import { STAGE_STYLES, stageLabel } from "@/lib/status";
import type { Lead } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Шапка карточки: кто это, на каком он этапе и чей сейчас ход. Всё остальное разложено по вкладкам. */
export function LeadHeader({ lead }: { lead: Lead }) {
  return (
    <header className="flex flex-col gap-3">
      <Link
        href="/dashboard/leads"
        className="inline-flex min-h-8 w-fit items-center gap-1.5 rounded-md text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden />К списку лидов
      </Link>

      <div className="flex items-center gap-3">
        <div
          aria-hidden
          className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-base font-semibold text-primary"
        >
          {leadInitials(lead.name)}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h1 className="break-words text-xl font-semibold tracking-tight">{lead.name}</h1>
            <span
              className={cn(
                "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium",
                STAGE_STYLES[lead.stage]
              )}
            >
              {stageLabel(lead.stage)}
            </span>
            <WaitingBadge lead={lead} />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-sm text-muted-foreground">
            <span>{lead.phone}</span>
            <PhoneLink phone={lead.phone} className="h-6 w-6 text-primary hover:bg-primary/10 hover:text-primary" />
            {lead.homeLocation && (
              <>
                <span aria-hidden>·</span>
                <span>{lead.homeLocation}</span>
              </>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}
