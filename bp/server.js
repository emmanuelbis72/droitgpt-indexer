import express from 'express';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import generatePdfRoute from './generatePdf.js';
import generateBusinessPlanRoute from './routes/generateBusinessPlan.js';
import generateNgoProjectRoute from './routes/generateNgoProject.js';
import generateLicenceMemoireRoute from './routes/generateLicenceMemoire.js';
import generateExcelAppRoute from './routes/generateExcelApp.js';
import generateGrantsManagementRoute from './routes/generateGrantsManagement.js';
import grantsRoute from './routes/grants.js';
import paymentsRoute from './routes/payments.js';
import legalDocumentRoute from './routes/generateLegalDocument.js';
import { requirePaymentIdentity } from './core/paymentIdentity.js';
import { usageReport } from './core/aiUsage.js';
import generatedDocumentsRoute from './routes/generatedDocuments.js';
import businessPlanPackRoute from './routes/businessPlanPack.js';
import { initGrantsDb } from './core/grantsDb.js';
import { startGrantsScheduler } from './core/grantsScheduler.js';
import { startGrantsPatrolScheduler } from './core/grantsPatrol.js';
import { startPersistentGenerationWorker } from './core/generationQueue.js';

dotenv.config();

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* =========================================================
   CORS (single source of truth)
   - No duplicate CORS middleware
========================================================= */
const allowedOriginPatterns = [
  /^http:\/\/localhost:\d+$/i,
  /^http:\/\/127\.0\.0\.1:\d+$/i,
  /^https:\/\/droitgpt-ui\.vercel\.app$/i,
  /^https:\/\/www\.droitgpt\.com$/i,
];

function isAllowedOrigin(origin) {
  // Allow non-browser calls (curl, powershell, server-to-server)
  if (!origin) return true;
  return allowedOriginPatterns.some((p) => p.test(origin));
}

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (isAllowedOrigin(origin)) {
    // If Origin is present, echo it back (best practice for credentials)
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    else res.setHeader('Access-Control-Allow-Origin', '*');

    // Prevent cache poisoning across origins
    res.setHeader('Vary', 'Origin');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Cron-Secret, X-Grants-Secret, X-Generation-User, X-DroitGPT-User, X-User-Email, X-User-Id, X-Payment-Order'
  );
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const PORT = process.env.PORT || 5001;

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use('/public', express.static(path.join(__dirname, 'public')));

// Verify account identity before any generation or document-history access.
app.use(['/generate-business-plan', '/generate-ngo-project', '/generate-academic', '/generate-memoire', '/generate-excel-app', '/generate-grants-management', '/generate-legal-document', '/documents'], requirePaymentIdentity);

// Routes
app.get('/admin/ai-usage', usageReport);
app.use('/generate-legal-document', legalDocumentRoute);
app.use('/generate-pdf', generatePdfRoute);
app.use('/generate-business-plan', generateBusinessPlanRoute);
app.use('/generate-ngo-project', generateNgoProjectRoute);
app.use('/generate-academic', generateLicenceMemoireRoute);
app.use('/generate-memoire', generateLicenceMemoireRoute);
app.use('/generate-excel-app', generateExcelAppRoute);
app.use('/generate-grants-management', generateGrantsManagementRoute);
app.use('/grants', grantsRoute);
app.use('/payments', paymentsRoute);
app.use('/documents', generatedDocumentsRoute);
app.use('/business-plan-pack', businessPlanPackRoute);

app.get('/grants-dashboard', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'grants-dashboard.html'));
});

// Download helper (TXT)
app.post('/download-business-plan', (req, res) => {
  try {
    const raw = req.body?.content;
    const content = typeof raw === 'string' ? raw : '';

    if (!content.trim()) {
      return res.status(400).json({
        error: 'INVALID_CONTENT',
        details: "Le champ 'content' est requis pour telecharger le business plan.",
      });
    }

    const baseName = (
      String(req.body?.fileName || req.body?.companyName || 'business-plan')
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .slice(0, 80) || 'business-plan'
    );

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.txt"`);
    return res.status(200).send(content);
  } catch (e) {
    return res.status(500).json({
      error: 'DOWNLOAD_FAILED',
      details: String(e?.message || e),
    });
  }
});

// Health
app.get('/', (_req, res) => {
  res.json({
    ok: true,
    message: 'Serveur de generation PDF operationnel.',
    endpoints: [
      '/generate-business-plan',
      '/generate-business-plan/premium',
      '/generate-business-plan/premium?async=1',
      '/generate-business-plan/premium/jobs/:id',
      '/generate-business-plan/premium/jobs/:id/result',
      '/generate-ngo-project/premium',
      '/generate-ngo-project/premium?async=1',
      '/generate-ngo-project/premium/jobs/:id',
      '/generate-ngo-project/premium/jobs/:id/result',
      '/generate-memoire',
      '/generate-academic/licence-memoire',
      '/generate-academic/licence-memoire?async=1',
      '/generate-academic/licence-memoire/jobs/:id',
      '/generate-academic/licence-memoire/jobs/:id/result',
      '/generate-grants-management',
      '/generate-grants-management/discover',
      '/generate-grants-management/watch/run',
      '/generate-grants-management/opportunities',
      '/generate-grants-management/opportunities/import',
      '/generate-grants-management/watch',
      '/grants-dashboard',
      '/generate-grants-management?async=1',
      '/generate-grants-management/jobs/:id',
      '/generate-grants-management/jobs/:id/result',
      '/grants/health',
      '/grants/opportunities',
      '/grants/search',
      '/grants/crawl',
      '/grants/patrol/status',
      '/grants/patrol/run',
      '/grants/sources',
      '/grants/jobs/:id',
      '/grants/jobs/:id/result',
      '/payments/health',
      '/payments/config',
      '/payments/mobile-money',
      '/payments/status/:orderNumber',
      '/payments/flexpay/callback',
      '/documents/health',
      '/documents',
      '/business-plan-pack/health',
      '/business-plan-pack/samples',
      '/business-plan-pack/samples/:id/download',
      '/business-plan-pack/download',
      '/download-business-plan',
    ],
  });
});

// 404
app.use((req, res) => {
  res.status(404).json({
    error: 'NOT_FOUND',
    method: req.method,
    path: req.originalUrl,
  });
});

// Error handler
app.use((err, req, res, _next) => {
  console.error('Unhandled error:', err);

  if (res.headersSent) return;

  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: 'INVALID_JSON',
      details: 'Corps JSON invalide.',
    });
  }

  return res.status(500).json({
    error: 'INTERNAL_SERVER_ERROR',
    details: String(err?.message || err),
    path: req.originalUrl,
  });
});

await initGrantsDb();
await startPersistentGenerationWorker();
startGrantsScheduler();
startGrantsPatrolScheduler();

app.listen(PORT, () => {
  console.log(`PDF Service en ligne sur http://localhost:${PORT}`);
});
