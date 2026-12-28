import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import express from "express";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { professionProfile, columnProfile } from "../core/excelProfiles.js";
import { validateDesign, normalizeBrief, generateExcelApp, designExcelApp } from "../core/excelOrchestrator.js";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "docgpt-excel-test-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  RENDER: "",
  REDIS_URL: "",
  QDRANT_URL: "",
  MONGODB_URI: "",
  PAYMENT_MONGODB_URI: "",
  FLEXPAY_ENABLED: "true",
  FLEXPAY_CURRENCY: "USD",
  FLEXPAY_TOKEN: "test",
  FLEXPAY_MERCHANT: "test",
  FLEXPAY_CALLBACK_URL: "https://example.invalid",
  FLEXPAY_PAYMENT_REQUIRED: "true",
  JWT_ACCESS_SECRET: "test-only",
  OPENAI_API_KEY: "test",
  DEEPSEEK_API_KEY: "",
  GENERATION_JOBS_DATA_DIR: dir,
  GENERATED_DOCUMENTS_DATA_DIR: dir,
  PAYMENT_CLAIMS_DIR: path.join(dir, "claims"),
});
after(() => fs.rm(dir, { recursive: true, force: true }));
const brief = normalizeBrief({ prompt: "Je gère les lots et les ventes en pharmacie", currency: "CDF" });

test("only validated fields and dependencies become calculations", async () => {
  const raw = professionProfile(brief);
  raw.tables[0].fields[0].formula = "untrusted";
  assert.throws(() => validateDesign(raw, brief), /never formulas/);
  delete raw.tables[0].fields[0].formula;
  const invalid = structuredClone(raw);
  invalid.tables[0].fields.at(-1).op = "WEBSERVICE";
  assert.throws(() => validateDesign(invalid, brief), /Invalid calculation/);
  raw.tables[0].fields.at(-1).args[0] = "missing";
  assert.throws(() => validateDesign(raw, brief), /Unknown field/);
  const circular = professionProfile(brief);
  Object.assign(circular.tables[2].fields[3], { op: "lookup", args: ["id", "items.id", "items.out"] });
  assert.throws(() => validateDesign(circular, brief), /Circular/);
  assert.throws(() => normalizeBrief({ prompt: "simple" }), /INVALID_BRIEF/);
});

test("legacy cashbook: valid names, aligned headings and executable dashboard formulas", async () => {
  const { xlsxBuffer } = await generateExcelApp({ ctx: { type: "cash_management" } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuffer);
  assert.equal(wb.getWorksheet("02_DATA_TX").getCell("A4").value, "ID");
  assert.equal(wb.getWorksheet("02_DATA_TX").getCell("I4").value, null);
  assert.match(wb.getWorksheet("04_DASHBOARD").getCell("B5").formula, /^SUMIFS/);
  assert.ok(wb.definedNames.getRanges("TYPES").ranges.length);
});

test("free text listing columns stays on the AI path; quoted sheet names are escaped", async () => {
  const request = normalizeBrief({
    prompt:
      "Je gère une boutique\nColonnes : Date, Article, Quantité, Prix\nAfficher mes ventes par mode de paiement.",
  });
  assert.equal(columnProfile(request), null);
  const plan = professionProfile(request);
  assert.equal(plan.chart.group, "sales.method");
  plan.tables[0].name = 'Articles "A"';
  const design = validateDesign(plan, request);
  const { xlsxBuffer } = await generateExcelApp({ ctx: { design } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuffer);
  assert.equal(wb.worksheets[0].getCell("A25").formula, `HYPERLINK("#'Articles ""A""'!A1","Articles ""A""")`);
});

test("custom professions: typed list, chained calculations and no executable expressions", async () => {
  const input = normalizeBrief({
    prompt:
      "Production agricole\nColonnes : Date, Culture [Riz|Maïs], Quantité, Prix, Ventes = Quantité * Prix, Coût, Marge = Ventes - Coût",
  });
  const design = validateDesign(columnProfile(input), input);
  assert.equal(design.tables[0].fields.at(-1).type, "money");
  const { xlsxBuffer } = await generateExcelApp({ ctx: { design } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuffer);
  assert.match(wb.worksheets[1].getCell("G505").formula, /E505-F505/);
  input.ctx.prompt += " , Test = WEBSERVICE(A1)";
  assert.throws(() => columnProfile(input), /INVALID_COLUMNS/);
});

test("FR and EN professional profiles compile with chart, valid range names and final row formulas", async () => {
  for (const lang of ["fr", "en"])
    for (const domain of ["pharmacie", "école", "ONG", "avocat", "caisse"]) {
      const b = normalizeBrief({ prompt: domain + " : suivre mon activité professionnelle", lang });
      const design = validateDesign(professionProfile(b), b);
      const { xlsxBuffer } = await generateExcelApp({ ctx: { design } });
      const zip = await JSZip.loadAsync(xlsxBuffer, { checkCRC32: true });
      assert.ok(zip.file("xl/charts/chart1.xml"));
      const xml = await zip.file("xl/workbook.xml").async("string");
      assert.match(xml, /fullCalcOnLoad="1"/);
      assert.match(xml, /name="Options_1"/);
      const data = await zip.file("xl/worksheets/sheet2.xml").async("string");
      assert.match(data, /<f>[^<]*505/);
      assert.doesNotMatch(data, /<f>=|#REF!|#NAME\?/);
      assert.ok(!zip.file("xl/vbaProject.bin"));
    }
});

test("workstation: linked payments, validation, printable record, editable year and row limits", async () => {
  const req = normalizeBrief({ ctx: { prompt: "École : frais scolaires et versements", year: 2027, rows: 250 } });
  const design = validateDesign(professionProfile(req), req);
  const { xlsxBuffer } = await generateExcelApp({ ctx: { design } });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuffer);
  const registry = wb.getWorksheet("Élèves"),
    payments = wb.getWorksheet("Paiements");
  assert.equal(registry.getCell("A6").protection.locked, false);
  assert.equal(registry.sheetProtection.sheet, true);
  assert.match(registry.getCell("E255").formula, /255/);
  assert.equal(registry.getCell("E256").formula, undefined);
  assert.match(payments.getCell("G6").formula, /Référence à vérifier/);
  assert.equal(payments.getCell("B6").dataValidation.formulae[0], "Linked_1");
  const archive = await JSZip.loadAsync(xlsxBuffer);
  assert.match(await archive.file("xl/charts/chart2.xml").async("string"), /<c:lineChart>/);
  assert.match(registry.getCell("H6").formula, /Code en double/);
  const record = wb.getWorksheet("Fiche"),
    monthly = wb.getWorksheet("Mensuel");
  assert.equal(record.getCell("I3").dataValidation.formulae[1], 255);
  assert.match(record.getCell("D5").formula, /INDEX/);
  assert.equal(monthly.getCell("C2").value, 2027);
  assert.match(monthly.getCell("D6").formula, /SUMIFS/);
  assert.ok(wb.getWorksheet("Guide").rowCount > 22);
});

function auth(sub) {
  const base = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const msg = base({ alg: "HS256" }) + "." + base({ sub, exp: Math.floor(Date.now() / 1000) + 900 });
  return {
    authorization:
      "Bearer " +
      msg +
      "." +
      crypto.createHmac("sha256", process.env.JWT_ACCESS_SECRET).update(msg).digest("base64url"),
  };
}
test("preview, owner-only paid async job, history, download and no double consumption", async () => {
  const { requirePaymentIdentity } = await import("../core/paymentIdentity.js");
  const { putJob } = await import("../core/jobStore.js");
  const app = express();
  app.use(express.json());
  app.use("/excel", requirePaymentIdentity, (await import("../routes/generateExcelApp.js")).default);
  app.use("/documents", requirePaymentIdentity, (await import("../routes/generatedDocuments.js")).default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (url, body, user = "owner", order = "") =>
    fetch(base + "/excel" + url, {
      method: "POST",
      headers: { ...auth(user), "Content-Type": "application/json", "X-Payment-Order": order },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post("/preview", { prompt: "Petit" })).status, 400);
    const columns = await post("/preview", {
      prompt: "Boulangerie\nColonnes : Date, Produit, Quantité, Prix, Total = Quantité * Prix",
    });
    assert.equal((await columns.json()).source, "columns");
    assert.equal(
      (await post("/preview", { prompt: "Je voudrais organiser mes observations de la lune" })).status,
      503,
    );
    const plan = await (await post("/preview", brief)).json();
    assert.equal(plan.source, "profile");
    const body = { previewId: plan.previewId, ctx: { design: { app: { name: "not trusted" } } } };
    assert.equal((await post("/", body)).status, 402);
    for (const who of ["owner", "other"])
      await putJob(
        {
          id: who,
          orderNumber: who,
          status: "paid",
          documentType: "excel_app",
          currency: "USD",
          amount: 5,
          userKey: "user:" + who,
        },
        { namespace: "payments" },
      );
    assert.equal((await post("/", body, "other", "other")).status, 410);
    const started = await post("/?async=1", body, "owner", "owner");
    assert.equal(started.status, 202);
    const { jobId } = await started.json();
    assert.equal((await post("/", body, "owner", "owner")).status, 402);
    const url = base + "/excel/jobs/" + jobId;
    assert.equal((await fetch(url)).status, 401);
    for (const path of ["", "/result"])
      assert.equal((await fetch(url + path, { headers: auth("other") })).status, 403);
    const options = { headers: auth("owner") };
    for (let i = 0; i < 100; i++) {
      const job = await (await fetch(url, options)).json();
      assert.notEqual(job.status, "error");
      if (job.status === "done") break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const response = await fetch(url + "/result", options);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-disposition"), /Pharmacie.*xlsx/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await response.arrayBuffer()));
    assert.match(wb.getWorksheet("Lots").getCell("K6").formula, /J6-I6/);
    assert.match(wb.getWorksheet("Lots").getCell("L6").numFmt, /CDF/);
    assert.equal(wb.getWorksheet("Lots").getCell("C6").dataValidation.type, "list");
    const history = await (await fetch(base + "/documents", options)).json();
    assert.ok(history.documents.some((d) => d.jobId === jobId && d.fileName.endsWith(".xlsx")));
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("DeepSeek contract: repair invalid design, never substitute another occupation", async () => {
  const app = express();
  app.use(express.json());
  let calls = 0;
  app.post("/chat/completions", (req, res) => {
    calls++;
    assert.match(req.body.messages[1].content, /pharmacie/);
    const content = calls === 2 ? JSON.stringify(professionProfile(brief)) : '{"tables":[]}';
    res.json({ choices: [{ message: { role: "assistant", content } }] });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  process.env.DEEPSEEK_BASE_URL = "http://127.0.0.1:" + server.address().port;
  process.env.DEEPSEEK_API_KEY = "test-only";
  try {
    const design = await designExcelApp(brief);
    assert.equal(design.tables[0].name, "Lots");
    assert.equal(calls, 2);
    await assert.rejects(designExcelApp(brief), /INVALID_DESIGN/);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
