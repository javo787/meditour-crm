import {
  cleanName,
  dossierFileName,
  fileNameFromDisposition,
  lenientName,
  resolveDossierName,
  suggestNameFromDocuments,
} from "./dossier-name";

// Все имена вымышленные.
const done = (patientNameOnDoc?: string) => ({ status: "done" as const, patientNameOnDoc });

describe("cleanName", () => {
  it("латиница, слова с заглавной, без обращений", () => {
    expect(cleanName("Mr. RAHIMOV FARRUKH")).toBe("Rahimov Farrukh");
    expect(cleanName("Mrs Karimova Madina")).toBe("Karimova Madina");
    expect(cleanName("  Бобоева   Мадина ")).toBe("Boboeva Madina");
    expect(cleanName("г-н Саидов Фаррух")).toBe("Saidov Farrukh");
  });

  it("«Kumari» остаётся: это часть имени, а не обращение", () => {
    expect(cleanName("Ms. Sunita Kumari")).toBe("Sunita Kumari");
  });

  it("убирает смайлики и цифры, сохраняет дефис и апостроф", () => {
    expect(cleanName("Madina Karimova 🌸")).toBe("Madina Karimova");
    expect(cleanName("anna-maria o'neil")).toBe("Anna-Maria O'Neil");
  });
});

describe("lenientName", () => {
  it("одно слово тоже годится для имени файла", () => {
    expect(lenientName("Мадина")).toBe("Madina");
  });

  it("номера, ссылки, «Контакт WhatsApp» и ники со знаками — нет", () => {
    expect(lenientName("+992 900 00 00 00")).toBe("");
    expect(lenientName("Контакт WhatsApp")).toBe("");
    expect(lenientName("madina@mail")).toBe("");
    expect(lenientName("Madi 🌸")).toBe("");
    expect(lenientName("Al")).toBe("");
    expect(lenientName("")).toBe("");
  });
});

describe("suggestNameFromDocuments", () => {
  it("берёт имя, подтверждённое несколькими документами, несмотря на разную транслитерацию", () => {
    const docs = [done("Karimova Madina"), done("КАРИМОВА МАДИНА"), done("Karimova M."), done("Qarimova Madina")];
    expect(suggestNameFromDocuments(docs)).toMatch(/^(Karimova|Qarimova) Madina$/);
  });

  it("при равенстве предпочитает самое частое написание, потом более полное", () => {
    const docs = [done("Saidov Farrukh"), done("Saidov Farrukh"), done("Saidov Farrukh Umarovich")];
    expect(suggestNameFromDocuments(docs)).toBe("Saidov Farrukh");
    expect(suggestNameFromDocuments([done("Saidov Farrukh"), done("Saidov Farrukh Umarovich")])).toBe("Saidov Farrukh Umarovich");
  });

  it("единственное имя на единственном документе подходит", () => {
    expect(suggestNameFromDocuments([done("Rahimov Izatullo"), done(undefined)])).toBe("Rahimov Izatullo");
  });

  it("документы называют разных людей и согласия нет — подсказки нет", () => {
    expect(suggestNameFromDocuments([done("Rahimov Izatullo"), done("Boboeva Dilnoza")])).toBeUndefined();
  });

  it("инициалы, пусто и неразобранные документы не считаются", () => {
    expect(suggestNameFromDocuments([done("Rahimov I."), done(undefined)])).toBeUndefined();
    expect(
      suggestNameFromDocuments([
        { status: "pending", patientNameOnDoc: "Rahimov Izatullo" },
        { status: "failed", patientNameOnDoc: "Rahimov Izatullo" },
      ])
    ).toBeUndefined();
    expect(suggestNameFromDocuments([])).toBeUndefined();
  });
});

describe("resolveDossierName", () => {
  const docs = [done("Karimova Madina"), done("Karimova Madina")];

  it("порядок: введённое → профиль → документы → имя из чата", () => {
    expect(resolveDossierName({ explicit: "Typed Name", profileName: "Profile Name", docs, leadName: "Бобоева Мадина" })).toBe("Typed Name");
    expect(resolveDossierName({ profileName: "Profile Name", docs, leadName: "Бобоева Мадина" })).toBe("Profile Name");
    expect(resolveDossierName({ docs, leadName: "Бобоева Мадина" })).toBe("Karimova Madina");
    expect(resolveDossierName({ leadName: "Бобоева Мадина" })).toBe("Boboeva Madina");
  });

  it("если полного имени нигде нет, подходит однословное имя из чата; номер и «Контакт» — нет", () => {
    expect(resolveDossierName({ leadName: "Мадина" })).toBe("Madina");
    expect(resolveDossierName({ leadName: "+992 900 00 00 00" })).toBe("");
    expect(resolveDossierName({ leadName: "Контакт WhatsApp" })).toBe("");
    expect(resolveDossierName({})).toBe("");
  });

  it("пробелы вокруг введённого имени не считаются именем", () => {
    expect(resolveDossierName({ explicit: "   ", docs })).toBe("Karimova Madina");
  });
});

describe("dossierFileName / fileNameFromDisposition", () => {
  it("имя в названии файла; без имени — patient", () => {
    expect(dossierFileName("Karimova Madina")).toBe("Dossier_Karimova_Madina.pdf");
    expect(dossierFileName("Каримова Мадина")).toBe("Dossier_Karimova_Madina.pdf");
    expect(dossierFileName("")).toBe("Dossier_patient.pdf");
    expect(dossierFileName("🌸🌸")).toBe("Dossier_patient.pdf");
  });

  it("достаёт имя файла из заголовка и не верит странным значениям", () => {
    expect(fileNameFromDisposition('attachment; filename="Dossier_Karimova_Madina.pdf"')).toBe("Dossier_Karimova_Madina.pdf");
    expect(fileNameFromDisposition('attachment; filename="../etc/passwd"')).toBeUndefined();
    expect(fileNameFromDisposition(null)).toBeUndefined();
    expect(fileNameFromDisposition("attachment")).toBeUndefined();
  });
});
