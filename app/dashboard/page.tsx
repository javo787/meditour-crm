import { headers } from "next/headers";

import { getLeadsByStage } from "@/lib/db";
import { areSectionsHidden } from "@/lib/hidden-sections";
import { KanbanBoard } from "@/components/leads/kanban-board";
import { KpiBar } from "@/components/leads/kpi-bar";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const columns = await getLeadsByStage();

  return (
    <div className="flex h-full flex-col p-4 sm:p-5">
      <div className="mb-4">
        <h1 className="text-lg font-semibold tracking-tight">Воронка лидов</h1>
        <p className="text-sm text-muted-foreground">
          Перетащите карточку пациента между этапами — статус обновится сразу
        </p>
      </div>
      <KpiBar columns={columns} showTouches={!areSectionsHidden(headers())} />
      <KanbanBoard initialColumns={columns} />
    </div>
  );
}
