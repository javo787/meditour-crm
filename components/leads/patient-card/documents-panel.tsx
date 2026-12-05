"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  FileText,
  Images,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
  Unlink,
  Upload,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ImageLightbox } from "@/components/leads/patient-card/image-lightbox";
import { crossDocumentWarnings, groupDocuments, languageName, suggestProfile } from "@/lib/documents";
import { dossierFileName, fileNameFromDisposition, resolveDossierName, suggestNameFromDocuments } from "@/lib/dossier-name";
import { DOCUMENTS_CHANGED_EVENT } from "@/lib/ui-events";
import type { DocumentCategory, DocumentStatus, DossierProfile, PatientDocument } from "@/lib/types";

const STATUS_LABEL: Record<DocumentStatus, string> = {
  new: "не разобран",
  pending: "в очереди",
  processing: "читаю…",
  done: "готово",
  failed: "ошибка",
};

const CATEGORY_LABEL: Record<DocumentCategory, string> = {
  report: "Документ (с переводом)",
  imaging: "Снимок (без перевода)",
  other: "Прочее",
};

const selectClass =
  "h-9 rounded-md border border-input bg-background px-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Фото с телефона — 4000×3000 и 5+ МБ. Для чтения документа хватает ~2200 px:
// загрузка по мобильному интернету быстрее, а модель получает меньше пикселей.
async function downscaleImage(file: File): Promise<File> {
  if (!file.type.startsWith("image/") || /heic|heif/.test(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const maxSide = Math.max(bitmap.width, bitmap.height);
    if (maxSide <= 2200 && file.size <= 1_500_000) {
      bitmap.close();
      return file;
    }
    const scale = Math.min(1, 2200 / maxSide);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

export function DocumentsPanel({
  leadId,
  leadName,
  initialDocuments,
  initialProfile,
}: {
  leadId: string;
  leadName: string;
  initialDocuments: PatientDocument[];
  initialProfile: DossierProfile;
}) {
  const [docs, setDocs] = useState(initialDocuments);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState(() =>
    resolveDossierName({ profileName: initialProfile.name, docs: initialDocuments, leadName })
  );
  // Если координатор сам правил поле имени, подсказки из документов его больше не перезаписывают.
  const nameTouched = useRef(false);
  const profileHasName = useRef(Boolean(initialProfile.name?.trim()));
  const [dob, setDob] = useState(initialProfile.dob ?? "");
  const [gender, setGender] = useState<"" | "Male" | "Female">(initialProfile.gender ?? "");
  const [selected, setSelected] = useState<string[]>([]); // в порядке выбора: первый — начало документа
  const fileInput = useRef<HTMLInputElement>(null);

  const groups = useMemo(() => groupDocuments(docs), [docs]);
  const crossWarnings = useMemo(() => crossDocumentWarnings(docs), [docs]);
  const suggestion = useMemo(() => suggestProfile(docs), [docs]);
  const suggestedName = useMemo(() => suggestNameFromDocuments(docs), [docs]);

  const inProgress = docs.some((d) => d.status === "pending" || d.status === "processing");
  const includedGroups = groups.filter(
    (g) => g.primary.status === "done" && g.primary.include && g.primary.category !== "other"
  );
  const unreviewed = includedGroups.filter((g) =>
    g.pages.some((p) => p.status === "done" && !p.reviewed)
  ).length;

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/leads/${leadId}/documents`, { cache: "no-store" });
      if (res.ok) setDocs((await res.json()).documents);
    } catch {
      // Нет связи — оставляем то, что уже на экране; следующий опрос повторит.
    }
  }, [leadId]);

  // Другая панель (запрос врачам) поставила фото из чата на чтение — подхватываем их и начинаем следить.
  useEffect(() => {
    const onChanged = () => void refresh();
    window.addEventListener(DOCUMENTS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(DOCUMENTS_CHANGED_EVENT, onChanged);
  }, [refresh]);

  const saveProfile = useCallback(
    (next: { name: string; dob: string; gender: "" | "Male" | "Female" }) => {
      void fetch(`/api/leads/${leadId}/dossier/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: next.name.trim(), dob: next.dob.trim(), gender: next.gender || undefined }),
      }).catch(() => undefined);
    },
    [leadId]
  );

  // Имя, которое прочитано на документах, подставляется в пустое поле, пока координатор его не трогал:
  // иначе PDF называется «Dossier_patient». Пока в профиле досье имени нет, сохраняем туда это имя:
  // следующие документы читаются уже с ним.
  useEffect(() => {
    if (profileHasName.current || nameTouched.current || !suggestedName) return;
    const next = name || suggestedName;
    setName(next);
    profileHasName.current = true;
    saveProfile({ name: next, dob, gender });
  }, [suggestedName, name, dob, gender, saveProfile]);

  // Дата рождения и пол, которые модель прочитала на документах, подставляются
  // в пустые поля (самое частое значение, минимум из двух документов).
  useEffect(() => {
    const nextDob = dob || suggestion.dob || "";
    const nextGender = gender || suggestion.gender || "";
    if (nextDob !== dob || nextGender !== gender) {
      setDob(nextDob);
      setGender(nextGender);
      saveProfile({ name, dob: nextDob, gender: nextGender });
    }
  }, [suggestion.dob, suggestion.gender, dob, gender, name, saveProfile]);

  // Пока что-то разбирается — обновляем список раз в 3 секунды. Разбор идёт
  // на сервере, страницу можно закрыть и вернуться позже.
  useEffect(() => {
    if (!inProgress) return;
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [inProgress, refresh]);

  async function uploadFiles(fileList: FileList | null) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) return;
    setNotice(null);
    const problems: string[] = [];
    let added = 0;
    let duplicates = 0;

    for (let i = 0; i < files.length; i++) {
      setBusy(`Загружаю ${i + 1} из ${files.length}…`);
      try {
        const form = new FormData();
        form.append("files", await downscaleImage(files[i]));
        const res = await fetch(`/api/leads/${leadId}/documents`, { method: "POST", body: form });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          problems.push(`${files[i].name}: ${data?.error ?? "ошибка загрузки"}`);
          continue;
        }
        added += data.documents.length;
        duplicates += data.duplicates;
        for (const r of data.rejected ?? []) problems.push(`${r.name}: ${r.reason}`);
      } catch {
        problems.push(`${files[i].name}: нет связи с сервером`);
      }
    }

    setBusy(null);
    if (fileInput.current) fileInput.current.value = "";
    const parts = [`Добавлено: ${added}`];
    if (duplicates > 0) parts.push(`уже были: ${duplicates}`);
    setNotice([parts.join(", "), ...problems].join("\n"));
    await refresh();
  }

  async function importFromChat() {
    setBusy("Беру фото из переписки…");
    setNotice(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/documents/import-chat`, { method: "POST" });
      const data = await res.json().catch(() => null);
      setNotice(
        res.ok
          ? data.added > 0
            ? `Добавлено фото из переписки: ${data.added}. Сейчас они разбираются.`
            : "Новых фото в переписке нет."
          : data?.error ?? "Не удалось взять фото из переписки"
      );
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  async function patchDoc(id: string, patch: Record<string, unknown>) {
    const res = await fetch(`/api/leads/${leadId}/documents/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      setNotice("Не удалось сохранить изменение");
      return;
    }
    const { document: updated } = await res.json();
    setDocs((prev) => prev.map((d) => (d.id === id ? updated : d)));
  }

  async function deleteDoc(id: string) {
    if (!window.confirm("Удалить документ вместе с переводом?")) return;
    const res = await fetch(`/api/leads/${leadId}/documents/${id}`, { method: "DELETE" });
    if (res.ok) {
      setSelected((prev) => prev.filter((x) => x !== id));
      await refresh(); // страницы удалённого документа становятся самостоятельными
    } else setNotice("Не удалось удалить документ");
  }

  function toggleSelect(id: string) {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function mergeSelected() {
    setBusy("Объединяю…");
    try {
      const res = await fetch(`/api/leads/${leadId}/documents/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: selected }),
      });
      const data = await res.json().catch(() => null);
      setNotice(res.ok ? "Документы объединены: в PDF это один раздел." : data?.error ?? "Не удалось объединить");
      if (res.ok) setSelected([]);
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  // «Проверено» на многостраничном документе относится ко всем его страницам.
  async function setReviewed(pages: PatientDocument[], value: boolean) {
    await Promise.all(pages.filter((p) => p.status === "done").map((p) => patchDoc(p.id, { reviewed: value })));
  }

  async function downloadPdf(force = false): Promise<void> {
    setBusy("Собираю PDF…");
    setNotice(null);
    try {
      const qs = new URLSearchParams();
      if (name.trim()) qs.set("name", name.trim());
      if (dob.trim()) qs.set("dob", dob.trim());
      if (gender) qs.set("gender", gender);
      if (force) qs.set("force", "1");
      const res = await fetch(`/api/leads/${leadId}/dossier?${qs}`);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        if (res.status === 409 && data?.code === "needs-confirmation") {
          setBusy(null);
          if (window.confirm(`${data.error}.\n\nСкачать PDF всё равно?`)) return downloadPdf(true);
          return;
        }
        setNotice(data?.error ?? "Не удалось собрать PDF");
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      // Имя файла выбирает сервер: он знает и профиль, и документы, и имя из чата.
      link.download = fileNameFromDisposition(res.headers.get("Content-Disposition")) ?? dossierFileName(name.trim());
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setNotice("Нет связи с сервером");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Документы пациента</CardTitle>
        <CardDescription>
          Фото и PDF → перевод на английский → один PDF для Medical Request. Снимки МРТ/КТ/рентген не переводятся.
        </CardDescription>
        <div className="flex flex-wrap gap-2 pt-1">
          <input
            ref={fileInput}
            type="file"
            multiple
            accept="image/*,application/pdf"
            className="hidden"
            onChange={(e) => uploadFiles(e.target.files)}
          />
          <Button size="sm" disabled={busy !== null} onClick={() => fileInput.current?.click()}>
            <Upload className="mr-1.5 h-4 w-4" />
            Добавить файлы
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={importFromChat}>
            <Images className="mr-1.5 h-4 w-4" />
            Фото из переписки
          </Button>
        </div>
        {busy && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" />
            {busy}
          </p>
        )}
        {notice && <p className="whitespace-pre-line text-xs text-muted-foreground">{notice}</p>}
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        {docs.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Пока пусто. Добавьте фото или PDF с телефона либо возьмите фото, которые пациент уже прислал в WhatsApp.
          </p>
        )}

        {selected.length >= 2 && (
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-muted/30 p-2">
            <Button size="sm" disabled={busy !== null} onClick={mergeSelected}>
              <Layers className="mr-1.5 h-4 w-4" />
              Объединить выбранные ({selected.length})
            </Button>
            <span className="text-xs text-muted-foreground">
              Для страниц одного документа. Первый выбранный (№1) станет началом, названием и датой раздела.
            </span>
            <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
              Сбросить
            </Button>
          </div>
        )}

        {groups.map((group) => (
          <div key={group.primary.id} className="flex flex-col gap-2">
            <DocumentRow
              doc={group.primary}
              leadId={leadId}
              pages={group.pages}
              extraWarnings={crossWarnings.get(group.primary.id)}
              selectionOrder={selected.indexOf(group.primary.id) + 1}
              onToggleSelect={toggleSelect}
              onPatch={patchDoc}
              onSetReviewed={setReviewed}
              onDelete={deleteDoc}
            />
            {group.pages.slice(1).map((page, i) => (
              <div key={page.id} className="ml-6">
                <DocumentRow
                  doc={page}
                  leadId={leadId}
                  pageLabel={`Страница ${i + 2}`}
                  extraWarnings={crossWarnings.get(page.id)}
                  onPatch={patchDoc}
                  onDelete={deleteDoc}
                />
              </div>
            ))}
          </div>
        ))}

        {docs.length > 0 && (
          <div className="mt-1 flex flex-col gap-3 rounded-md border border-border bg-muted/30 p-3">
            <p className="text-sm font-medium">PDF-досье</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Имя латиницей (как в паспорте)
                <Input
                  value={name}
                  onChange={(e) => {
                    nameTouched.current = true;
                    setName(e.target.value);
                  }}
                  onBlur={() => {
                    if (name.trim()) profileHasName.current = true;
                    saveProfile({ name, dob, gender });
                  }}
                  placeholder="Rahimov Izatullo"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Дата рождения (необязательно)
                <Input
                  value={dob}
                  onChange={(e) => setDob(e.target.value)}
                  onBlur={() => saveProfile({ name, dob, gender })}
                  placeholder="19 Apr 1988"
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Пол (необязательно)
                <select
                  className={selectClass}
                  value={gender}
                  onChange={(e) => {
                    const g = e.target.value as "" | "Male" | "Female";
                    setGender(g);
                    saveProfile({ name, dob, gender: g });
                  }}
                >
                  <option value="">—</option>
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                </select>
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" disabled={busy !== null || inProgress || includedGroups.length === 0} onClick={() => downloadPdf()}>
                <Download className="mr-1.5 h-4 w-4" />
                Скачать PDF
              </Button>
              <span className="text-xs text-muted-foreground">
                {inProgress
                  ? "Идёт разбор — PDF станет доступен после него."
                  : includedGroups.length === 0
                  ? "Нет готовых документов для PDF."
                  : `В PDF: ${includedGroups.length}${unreviewed > 0 ? ` · не проверено: ${unreviewed}` : " · всё проверено"}`}
              </span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function DocumentRow({
  doc,
  leadId,
  pages,
  pageLabel,
  extraWarnings,
  selectionOrder,
  onToggleSelect,
  onPatch,
  onSetReviewed,
  onDelete,
}: {
  doc: PatientDocument;
  leadId: string;
  /** Для главного документа: все его страницы, включая первую. */
  pages?: PatientDocument[];
  /** Для страницы 2+: подпись; такая строка без категории/«В PDF»/«Проверено». */
  pageLabel?: string;
  extraWarnings?: string[];
  selectionOrder?: number;
  onToggleSelect?: (id: string) => void;
  onPatch: (id: string, patch: Record<string, unknown>) => Promise<void>;
  onSetReviewed?: (pages: PatientDocument[], value: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const isPage = Boolean(pageLabel);
  const allWarnings = [...(doc.warnings ?? []), ...(extraWarnings ?? [])];
  const groupPages = pages ?? [doc];
  const reviewedAll = groupPages.filter((p) => p.status === "done").every((p) => p.reviewed);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(doc.title ?? "");
  const [date, setDate] = useState(doc.docDate ?? "");
  const [translation, setTranslation] = useState(doc.translationEn ?? "");
  const [previewOpen, setPreviewOpen] = useState(false); // фото увеличено на весь экран

  // Когда разбор закончился и пришли поля — подтягиваем их в черновики.
  useEffect(() => setTitle(doc.title ?? ""), [doc.title]);
  useEffect(() => setDate(doc.docDate ?? ""), [doc.docDate]);
  useEffect(() => setTranslation(doc.translationEn ?? ""), [doc.translationEn]);

  const fileUrl = `/api/leads/${leadId}/documents/${doc.id}/file`;
  const isDone = doc.status === "done";
  const isImage = doc.mimeType.startsWith("image/") && !/heic|heif/.test(doc.mimeType);
  const busyStatus = doc.status === "pending" || doc.status === "processing";

  return (
    <div className="rounded-md border border-border p-3">
      <div className="flex items-start gap-3">
        {isImage ? (
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            title="Увеличить"
            aria-label="Увеличить фото документа"
            className="flex h-14 w-14 shrink-0 cursor-zoom-in items-center justify-center overflow-hidden rounded-md border border-border bg-muted"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={fileUrl} alt={doc.filename} className="h-full w-full object-cover" />
          </button>
        ) : (
          // PDF и фото в формате HEIC браузер в окне не покажет — открываем файл отдельной вкладкой.
          <a
            href={fileUrl}
            target="_blank"
            rel="noreferrer"
            className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted"
          >
            <FileText className="h-6 w-6 text-muted-foreground" />
          </a>
        )}
        {previewOpen && (
          <ImageLightbox src={fileUrl} alt={doc.title || doc.filename} onClose={() => setPreviewOpen(false)} />
        )}
        {!isPage && isDoneForSelect(doc) && onToggleSelect && (
          <button
            type="button"
            onClick={() => onToggleSelect(doc.id)}
            title="Выбрать для объединения страниц"
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border text-[11px] ${
              selectionOrder ? "border-primary bg-primary text-primary-foreground" : "border-input"
            }`}
          >
            {selectionOrder || ""}
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {pageLabel && <span className="text-xs text-muted-foreground">{pageLabel} ·</span>}
            <span className="truncate text-sm font-medium">{doc.title || doc.filename}</span>
            {doc.handwritten && <Badge variant="outline">рукописный</Badge>}
            <Badge variant={doc.status === "failed" ? "destructive" : isDone ? "secondary" : "outline"}>
              {busyStatus && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
              {STATUS_LABEL[doc.status]}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {isDone
              ? `${CATEGORY_LABEL[doc.category ?? "other"]} · ${doc.docDate ?? "без даты"} · ${languageName(doc.sourceLanguage) ?? "язык не определён"}`
              : doc.filename}
          </p>
          {doc.error && <p className="text-xs text-destructive">{doc.error}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isDone && (
            <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setOpen((v) => !v)} title="Показать перевод">
              {open ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </Button>
          )}
          {isPage && (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={() => onPatch(doc.id, { unmerge: true })}
              title="Отделить от документа"
            >
              <Unlink className="h-4 w-4" />
            </Button>
          )}
          <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => onDelete(doc.id)} title="Удалить">
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {allWarnings.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1">
          {allWarnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {w}
            </li>
          ))}
        </ul>
      )}

      {(doc.status === "new" || doc.status === "failed") && (
        <Button size="sm" variant="outline" className="mt-2" onClick={() => onPatch(doc.id, { queue: true })}>
          {doc.status === "new" ? <Play className="mr-1.5 h-4 w-4" /> : <RefreshCw className="mr-1.5 h-4 w-4" />}
          {doc.status === "new" ? "Разобрать" : "Повторить"}
        </Button>
      )}

      {isDone && !isPage && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          <select
            className={selectClass}
            value={doc.category ?? "other"}
            onChange={(e) => onPatch(doc.id, { category: e.target.value, include: e.target.value !== "other" })}
          >
            {(Object.keys(CATEGORY_LABEL) as DocumentCategory[]).map((c) => (
              <option key={c} value={c}>
                {CATEGORY_LABEL[c]}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={doc.include} onChange={(e) => onPatch(doc.id, { include: e.target.checked })} />В PDF
          </label>
          {doc.category !== "other" && (
            <label className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={reviewedAll}
                onChange={(e) =>
                  onSetReviewed ? onSetReviewed(groupPages, e.target.checked) : onPatch(doc.id, { reviewed: e.target.checked })
                }
              />
              Проверено{groupPages.length > 1 ? ` (все ${groupPages.length} стр.)` : ""}
            </label>
          )}
          <Button size="sm" variant="ghost" onClick={() => onPatch(doc.id, { queue: true })} title="Прочитать заново">
            <RefreshCw className="mr-1.5 h-4 w-4" />
            Заново
          </Button>
        </div>
      )}

      {isDone && open && (
        <div className="mt-3 flex flex-col gap-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_160px]">
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => title.trim() && title !== (doc.title ?? "") && onPatch(doc.id, { title })}
              placeholder="Название"
            />
            <Input
              value={date}
              onChange={(e) => setDate(e.target.value)}
              onBlur={() => date !== (doc.docDate ?? "") && onPatch(doc.id, { docDate: date })}
              placeholder="12 Mar 2026"
            />
          </div>
          {doc.category === "report" ? (
            <>
              <Textarea
                value={translation}
                onChange={(e) => setTranslation(e.target.value)}
                onBlur={() => translation !== (doc.translationEn ?? "") && onPatch(doc.id, { translationEn: translation })}
                rows={10}
                className="text-sm"
              />
              {doc.originalText && (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer">Текст оригинала (расшифровка)</summary>
                  <pre className="mt-1 whitespace-pre-wrap font-sans">{doc.originalText}</pre>
                </details>
              )}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              {doc.category === "imaging"
                ? "Снимок идёт в PDF только строкой в списке «приложено оригиналом» — отправьте сам снимок отдельным фото."
                : "Этот файл не попадёт в PDF."}{" "}
              Если определено неверно, поменяйте категорию и нажмите «Заново».
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// Выбирать для объединения можно только разобранные документы.
function isDoneForSelect(doc: PatientDocument) {
  return doc.status === "done";
}
