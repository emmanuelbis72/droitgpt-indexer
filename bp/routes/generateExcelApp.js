// bp/routes/generateExcelApp.js
import express from "express";
import fs from "node:fs";

import { designExcelApp, excelName, normalizeBrief, validateDesign } from "../core/excelOrchestrator.js";
import { columnProfile, professionProfile } from "../core/excelProfiles.js";
import { makeJobId, getJob, putJob } from "../core/jobStore.js";
import { resolveGenerationUserKey } from "../core/generationQueue.js";
import { enqueuePaidGenerationJob } from "../core/paidGeneration.js";
import { trackDocument } from "../core/aiUsage.js";
import { ensureJobAccess } from "../core/jobAccess.js";
import { verifyPaidPaymentForRequest } from "../core/flexpayPayments.js";
import { rememberGeneratedDocument } from "../core/generatedDocumentTracker.js";

const router = express.Router();

const JOB_TTL_MS = Number(process.env.EXCEL_JOB_TTL_MS || 1000 * 60 * 60 * 24 * 30); // 30 days
const JOB_NAMESPACE = "excel";
const PREVIEWS = "excel-preview";
const DAY = 86400000;
const attempts = new Map();
const pending = new Set();

router.post("/preview", async (req, res) => {
  const userKey = resolveGenerationUserKey(req);
  const now = Date.now();
  for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
  const quota = attempts.get(userKey) || { count: 0, until: now + 3600000 };
  if (pending.has(userKey) || quota.count >= 10 || pending.size >= 6) {
    return res.status(429).json({ details: "Trop de demandes de conception. Réessayez plus tard." });
  }
  pending.add(userKey);
  try {
    const brief = normalizeBrief(req.body);
    const id=makeJobId();
    attempts.set(userKey, { ...quota, count: quota.count + 1 });
    let design,
      source = "ai";
    try {
      const columns = columnProfile(brief);
      if (columns) {
        design = validateDesign(columns, brief);
        source = "columns";
      }
    } catch {
      return res
        .status(422)
        .json({
          details:
            "Colonnes invalides. Indiquez 3 à 15 champs distincts séparés par des virgules, puis un calcul entre deux champs précédents, par exemple Total = Quantité * Prix.",
        });
    }
    if (!design) {
      try {
        design = await trackDocument({jobId:id,service:"excel_app",preview:true,mode:"preview"},()=>designExcelApp(brief));
      } catch (error) {
        if (error.message === "UNSUPPORTED_BRIEF")
          return res
            .status(422)
            .json({ details: "Décrivez un besoin de gestion réalisable dans un fichier Excel." });
        console.warn(
          "[EXCEL] design unavailable",
          error.status || (error.message === "INVALID_DESIGN" ? "invalid" : "unavailable"),
        );
        const candidate = professionProfile(brief);
        if (!candidate)
          return res
            .status(503)
            .json({
              details:
                "Conception sur mesure indisponible. Aucun modèle adapté trouvé. Réessayez plus tard, sans payer.",
            });
        design = validateDesign(candidate, brief);
        source = "profile";
      }
    }
    const expiresAt = Date.now() + DAY;
    await putJob({ id, userKey, design, expiresAt }, { namespace: PREVIEWS, ttlMs: DAY });
    res.set("Cache-Control", "no-store").json({ previewId: id, design, source, expiresAt });
  } catch (error) {
    if (error.message === "INVALID_BRIEF")
      return res
        .status(400)
        .json({ details: "Décrivez votre besoin en 20 à 3 000 caractères et sélectionnez une devise." });
    res.status(503).json({ details: "Impossible de préparer le classeur. Réessayez avant de payer." });
  } finally {
    pending.delete(userKey);
  }
});

// POST /generate-excel-app?async=1
router.post("/", async (req, res) => {
  const asyncMode = String(req.query.async || "") === "1";

  const body = req.body || {};
  try {
    const paymentCheck = await verifyPaidPaymentForRequest(req, "excel_app");
    if (!paymentCheck.ok) return res.status(paymentCheck.statusCode || 402).json(paymentCheck.body);
    let lang = body.lang === "en" ? "en" : "fr";
    let ctx;
    if (body.previewId) {
      const preview =
        typeof body.previewId === "string" && /^[a-f0-9-]{36}$/.test(body.previewId)
          ? await getJob(body.previewId, { namespace: PREVIEWS })
          : null;
      if (
        !preview?.design ||
        preview.expiresAt <= Date.now() ||
        preview.userKey !== resolveGenerationUserKey(req)
      ) {
        return res
          .status(410)
          .json({ error: "PREVIEW_EXPIRED", details: "Refaites l’aperçu. Votre paiement n’a pas été utilisé." });
      }
      lang = preview.design.app.lang;
      ctx = { design: preview.design, appName: preview.design.app.name };
    } else if (
      body.ctx?.type &&
      !body.ctx.notes &&
      !body.ctx.prompt &&
      [
        "cash_management",
        "school_management",
        "stock_sales",
        "project_budget",
        "inventory_sales",
        "ngo_budget_me",
        "hr_payroll",
      ].includes(body.ctx.type)
    ) {
      ctx = { type: body.ctx.type, appName: String(body.ctx.appName || "").slice(0, 80) };
    } else {
      return res
        .status(422)
        .json({ details: "Actualisez la page et validez un aperçu avant de générer. Aucun paiement utilisé." });
    }
    const id = makeJobId();
    const title = ctx?.appName || "Progiciel Excel";
    const queued = await enqueuePaidGenerationJob({
      req,
      jobId: id,
      namespace: JOB_NAMESPACE,
      ttlMs: JOB_TTL_MS,
      meta: { documentType: "excel_app", excelPreviewId: body.previewId || null },
      processor: "excel_app",
      payload: { lang, ctx },
    });

    if (!queued.accepted) {
      return res.status(queued.statusCode || 429).json(queued.body);
    }

    await rememberGeneratedDocument(req, {
      jobId: id,
      documentType: "excel_app",
      label: "Progiciel Excel",
      title,
      fileName: excelName(title) + ".xlsx",
      paymentOrderNumber: paymentCheck.orderNumber,
      regenerationBody: body.previewId ? { previewId: body.previewId } : { lang, ctx },
      regeneratePath: "/generate-excel-app?async=1",
      statusPath: `/generate-excel-app/jobs/${id}`,
      resultPath: `/generate-excel-app/jobs/${id}/result`,
      statusTemplate: "/generate-excel-app/jobs/{jobId}",
      resultTemplate: "/generate-excel-app/jobs/{jobId}/result",
    });

    if (asyncMode) return res.status(202).json({ jobId: id, status: "queued", queue: queued.queue });

    const doneJob = await queued.completion;
    return writeExcelJobResult(res, doneJob);
  } catch (e) {
    console.error("[EXCEL] generation failed", e.name);
    return res
      .status(500)
      .json({
        error: "EXCEL_GENERATION_FAILED",
        details: "Impossible de confirmer le lancement. Consultez Mes documents avant de réessayer.",
      });
  }
});

// GET /generate-excel-app/jobs/:id
router.get("/jobs/:id", (req, res) => {
  const id = req.params.id;
  getJob(id, { namespace: JOB_NAMESPACE })
    .then((job) => {
      if (!job) return res.status(404).json({ error: "JOB_NOT_FOUND" });
      if (!ensureJobAccess(req, res, job)) return;
      return res.json({
        jobId: id,
        status: job.status,
        error:
          job.status === "error" ? "La création du classeur a échoué. Contactez le support sans repayer." : null,
        doneAt: job.doneAt || null,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      });
    })
    .catch(() => res.status(500).json({ error: "JOB_STORE_ERROR" }));
});

// GET /generate-excel-app/jobs/:id/result
router.get("/jobs/:id/result", (req, res) => {
  const id = req.params.id;
  getJob(id, { namespace: JOB_NAMESPACE })
    .then((job) => {
      if (!job) return res.status(404).json({ error: "JOB_NOT_FOUND" });
      if (!ensureJobAccess(req, res, job)) return;
      return writeExcelJobResult(res, job);
    })
    .catch(() => res.status(500).json({ error: "JOB_STORE_ERROR" }));
});

function writeExcelJobResult(res, job) {
  if (!job) return res.status(404).json({ error: "JOB_NOT_FOUND" });
  if (job.status !== "done" || (!job.result?.filePath && !job.result?.xlsxBase64)) {
    return res.status(409).json({ error: "JOB_NOT_READY", status: job.status, message: job.error || null });
  }

  const fp = job.result.filePath;
  const buffer =
    fp && fs.existsSync(fp)
      ? fs.readFileSync(fp)
      : job.result.xlsxBase64
        ? Buffer.from(job.result.xlsxBase64, "base64")
        : null;
  if (!buffer) {
    return res.status(410).json({ error: "RESULT_EXPIRED" });
  }

  const fileName = `${job.result.fileNameBase || "excel-app"}.xlsx`;
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  return res.status(200).send(buffer);
}

export default router;
