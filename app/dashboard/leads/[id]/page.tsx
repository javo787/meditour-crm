import { notFound } from "next/navigation";

import {
  getCallLogs,
  getCaseAssistantMessages,
  getCompletenessReport,
  getDocuments,
  getDossierProfile,
  getLead,
  getMessages,
} from "@/lib/db";
import { getBriefForDisplay } from "@/lib/call-brief-service";
import { isCallDue } from "@/lib/call-plan";
import { AnamnesisPanel } from "@/components/leads/patient-card/anamnesis-panel";
import { CallPanel } from "@/components/leads/patient-card/call-panel";
import { CaseAssistantPanel } from "@/components/leads/patient-card/case-assistant-panel";
import { ChatPanel } from "@/components/leads/patient-card/chat-panel";
import { CompletenessPanel } from "@/components/leads/patient-card/completeness-panel";
import { DocumentsPanel } from "@/components/leads/patient-card/documents-panel";
import { NotesPanel } from "@/components/leads/patient-card/notes-panel";
import { StagePanel } from "@/components/leads/patient-card/stage-panel";
import { TagsPanel } from "@/components/leads/patient-card/tags-panel";
import { LeadHeader } from "@/components/leads/lead-header";
import { LeadWorkspace, type TabBadge } from "@/components/leads/lead-workspace";

export default async function LeadDetailPage({ params }: { params: { id: string } }) {
  const lead = await getLead(params.id);
  if (!lead) notFound();
  const messages = await getMessages(params.id);
  const caseAssistantMessages = await getCaseAssistantMessages(params.id);
  const [documents, dossierProfile, completeness, callLogs] = await Promise.all([
    getDocuments(params.id),
    getDossierProfile(params.id),
    getCompletenessReport(params.id),
    getCallLogs(params.id),
  ]);
  const callBrief = await getBriefForDisplay(lead, callLogs);

  const missing = completeness?.missingRequired ?? [];
  const badges: Partial<Record<"overview" | "chat" | "documents" | "request", TabBadge>> = {
    overview: isCallDue(lead, new Date()) ? { dot: true, tone: "alert", label: "пора звонить" } : undefined,
    chat: messages.length > 0 ? { count: messages.length, label: "сообщений" } : undefined,
    documents: documents.length > 0 ? { count: documents.length, label: "документов" } : undefined,
    request: missing.length > 0 ? { count: missing.length, tone: "warn", label: "не хватает обязательного" } : undefined,
  };

  return (
    <div data-lead-scroll className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-4 p-4 sm:p-5">
        <LeadHeader lead={lead} />
        <LeadWorkspace
          badges={badges}
          panels={{
            overview: (
              <>
                <CallPanel
                  leadId={lead.id}
                  stage={lead.stage}
                  noResponse={lead.noResponse}
                  initialPlan={lead.callPlan ?? null}
                  initialNextTouch={lead.nextTouch}
                  initialBrief={callBrief}
                  initialLogs={callLogs}
                />
                <AnamnesisPanel lead={lead} />
              </>
            ),
            chat: <ChatPanel leadId={lead.id} initialMessages={messages} initialAiPaused={lead.aiPaused} />,
            documents: (
              <>
                <DocumentsPanel
                  leadId={lead.id}
                  leadName={lead.name}
                  initialDocuments={documents}
                  initialProfile={dossierProfile}
                />
                <CompletenessPanel leadId={lead.id} initialReport={completeness} lastMessageAt={lead.lastMessageAt} />
              </>
            ),
            request: (
              <CaseAssistantPanel
                leadId={lead.id}
                initialMessages={caseAssistantMessages}
                initialMissing={missing}
              />
            ),
          }}
          rail={
            <>
              <StagePanel lead={lead} />
              <TagsPanel leadId={lead.id} initialTags={lead.tags} />
              <NotesPanel leadId={lead.id} initialNotes={lead.notes} />
            </>
          }
        />
      </div>
    </div>
  );
}
