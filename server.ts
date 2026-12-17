import express from 'express';
import type { Request, Response } from 'express';
import { GoogleGenAI, Type } from '@google/genai';
import path from 'path';
import fs from 'fs/promises';
import { existsSync, mkdirSync } from 'fs';
import zlib from 'zlib';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);

app.use(express.json({ limit: '100mb' }));

// Persistent Site Dataset Repository (disk-backed compressed JSON)
const DATASETS_DIR = path.resolve(__dirname, 'data', 'datasets');
const INDEX_FILE = path.join(DATASETS_DIR, '_index.json');
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{3,80}$/;

interface SiteDatasetSummary {
  id: string;
  name: string;
  version: string;
  uploadedAt: string;
  savedToSiteAt: string;
  rowCount: number;
  fileType: string;
  isDemo: boolean;
  description?: string;
  hasTrainedModels: boolean;
  championModelName?: string;
  sizeBytes: number;
}

interface SiteDatasetIndex {
  activeDatasetId: string | null;
  datasets: SiteDatasetSummary[];
}

function ensureDatasetsDir() {
  if (!existsSync(DATASETS_DIR)) {
    mkdirSync(DATASETS_DIR, { recursive: true });
  }
}

function resolveDatasetFilePath(id: string): string | null {
  if (!SAFE_ID_REGEX.test(id)) return null;
  const resolved = path.resolve(DATASETS_DIR, `${id}.json.gz`);
  if (!resolved.startsWith(DATASETS_DIR + path.sep)) return null;
  return resolved;
}

async function readDatasetIndex(): Promise<SiteDatasetIndex> {
  ensureDatasetsDir();
  try {
    const raw = await fs.readFile(INDEX_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as SiteDatasetIndex;
    const result: SiteDatasetIndex = {
      activeDatasetId: parsed.activeDatasetId ?? null,
      datasets: Array.isArray(parsed.datasets) ? parsed.datasets : [],
    };
    if (result.datasets.length > 0) return result;
  } catch {
    // Fall through to check permanent bundled default dataset
  }
  return await seedFromPermanentSiteDataset();
}

async function seedFromPermanentSiteDataset(): Promise<SiteDatasetIndex> {
  const candidates = [
    path.resolve(__dirname, 'public', 'site-data', 'default-dataset.json'),
    path.resolve(__dirname, 'dist', 'site-data', 'default-dataset.json'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const rawJson = await fs.readFile(candidate, 'utf-8');
      const bundle = JSON.parse(rawJson);
      if (!bundle?.meta?.id || !Array.isArray(bundle.cleanedRows)) continue;

      const sanitizedId = String(bundle.meta.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
      const filePath = resolveDatasetFilePath(sanitizedId);
      if (!filePath) continue;

      const compressed = await gzipAsync(Buffer.from(rawJson, 'utf-8'));
      ensureDatasetsDir();
      await fs.writeFile(filePath, compressed);

      const models = Array.isArray(bundle.models) ? bundle.models : [];
      const champion = models.find((m: { isChampion?: boolean; name?: string }) => m.isChampion) || models[0] || null;
      const savedToSiteAt = bundle.savedToSiteAt || bundle.meta.uploadedAt || new Date().toISOString();

      const summary: SiteDatasetSummary = {
        id: sanitizedId,
        name: String(bundle.meta.name).slice(0, 200),
        version: String(bundle.meta.version || 'v1.0').slice(0, 40),
        uploadedAt: String(bundle.meta.uploadedAt || savedToSiteAt),
        savedToSiteAt,
        rowCount: bundle.cleanedRows.length,
        fileType: String(bundle.meta.fileType || 'FILE_UPLOAD').slice(0, 40),
        isDemo: Boolean(bundle.meta.isDemo),
        description: bundle.meta.description ? String(bundle.meta.description).slice(0, 500) : undefined,
        hasTrainedModels: models.length > 0,
        championModelName: champion?.name ? String(champion.name) : undefined,
        sizeBytes: compressed.length,
      };

      const index: SiteDatasetIndex = {
        activeDatasetId: sanitizedId,
        datasets: [summary],
      };
      await writeDatasetIndex(index);
      return index;
    } catch {
      // Try next candidate
    }
  }
  return { activeDatasetId: null, datasets: [] };
}

async function writePermanentSiteSnapshot(jsonStr: string): Promise<void> {
  const targets = [path.resolve(__dirname, 'public', 'site-data')];
  const distDir = path.resolve(__dirname, 'dist');
  if (existsSync(distDir)) {
    targets.push(path.join(distDir, 'site-data'));
  }
  for (const dir of targets) {
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const targetFile = path.join(dir, 'default-dataset.json');
      const tmpFile = `${targetFile}.tmp_${Date.now()}`;
      await fs.writeFile(tmpFile, jsonStr, 'utf-8');
      await fs.rename(tmpFile, targetFile);
    } catch (err) {
      console.warn('Could not update static site-data snapshot:', err);
    }
  }
}

async function writeDatasetIndex(index: SiteDatasetIndex): Promise<void> {
  ensureDatasetsDir();
  const tmpFile = `${INDEX_FILE}.tmp_${Date.now()}`;
  await fs.writeFile(tmpFile, JSON.stringify(index, null, 2), 'utf-8');
  await fs.rename(tmpFile, INDEX_FILE);
}

// Initialize GoogleGenAI server-side with telemetry header
const getGeminiClient = () => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
};

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  const hasKey = !!process.env.GEMINI_API_KEY;
  res.json({ status: 'ok', hasKey, defaultModel: 'gemini-3.8-flash' });
});

// Chat endpoint: takes a natural language prompt, dataset metadata/context, and history
app.post('/api/gemini/chat', async (req: Request, res: Response) => {
  try {
    const { message, history, context, model = 'gemini-3.8-flash' } = req.body;
    const ai = getGeminiClient();

    if (!ai) {
      return res.status(503).json({
        error: 'Gemini API key is not configured in server environment.',
        fallback: true,
      });
    }

    const systemInstruction = `You are BritConnect Analyst, the senior AI telemetry and retention intelligence assistant for BritConnect, a major UK telecommunications provider.
CRITICAL NON-NEGOTIABLE OPERATING PRINCIPLES:
1. Real numbers only: Never invent figures. Every metric must be grounded in the provided dataset context or computed results.
2. Carefully distinguish correlation vs causation: Say "associated with", never "causes", unless from a controlled holdout campaign.
3. No raw row leak: You work strictly with aggregated metrics, schema details, and verified query results.
4. If a question is ambiguous, ask 1 concise clarifying question.
5. If data is missing for a requested calculation, state explicitly which column is required.
6. Tone: Authoritative, calm, executive-ready, UK business terminology (GBP £, UK nations: England, Scotland, Wales, Northern Ireland).

Available Context:
${JSON.stringify(context || {}, null, 2)}
`;

    const contents = [
      ...(Array.isArray(history)
        ? history.map((h: { role: string; text: string }) => ({
            role: h.role === 'user' ? 'user' : 'model',
            parts: [{ text: h.text }],
          }))
        : []),
      {
        role: 'user',
        parts: [{ text: message }],
      },
    ];

    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction,
      },
    });

    const replyText = response.text || 'I could not generate an analysis for this query.';
    return res.json({ text: replyText });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Error in /api/gemini/chat:', errorMsg);
    return res.status(500).json({ error: errorMsg, fallback: true });
  }
});

// Retention Recommendations endpoint with structured JSON schema
app.post('/api/gemini/recommendations', async (req: Request, res: Response) => {
  try {
    const { evidencePack, model = 'gemini-3.8-flash' } = req.body;
    const ai = getGeminiClient();

    if (!ai) {
      return res.status(503).json({
        error: 'Gemini API key not configured.',
        fallback: true,
      });
    }

    const systemInstruction = `You are the Lead Retention Strategist for BritConnect UK.
Analyze the provided customer evidence pack and formulate a prioritized, compliant, and highly specific retention action plan.
Follow strict British telecommunications norms, UK GDPR, and Ofcom guidance.
Every root cause must cite verified metrics from the evidence pack.
Do NOT invent churn probabilities or revenue; use those provided.
Keep recommendations sharp, actionable, with explicit owner assignments, deadlines, and KPIs.`;

    const prompt = `Formulate a structured retention plan for the following evidence pack:
${JSON.stringify(evidencePack, null, 2)}`;

    const response = await ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            scope: { type: Type.STRING },
            subject: { type: Type.STRING },
            riskTier: { type: Type.STRING },
            churnProbability: { type: Type.NUMBER },
            headline: { type: Type.STRING },
            rootCauses: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  driver: { type: Type.STRING },
                  evidence: { type: Type.STRING },
                  shareOfRisk: { type: Type.NUMBER },
                },
                required: ['driver', 'evidence', 'shareOfRisk'],
              },
            },
            actions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  priority: { type: Type.STRING },
                  title: { type: Type.STRING },
                  why: { type: Type.STRING },
                  channel: { type: Type.STRING },
                  offerGuidance: { type: Type.STRING },
                  steps: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        step: { type: Type.INTEGER },
                        description: { type: Type.STRING },
                        owner: { type: Type.STRING },
                        dueInDays: { type: Type.INTEGER },
                      },
                      required: ['step', 'description', 'owner', 'dueInDays'],
                    },
                  },
                  expectedImpact: {
                    type: Type.OBJECT,
                    properties: {
                      churnReductionPoints: { type: Type.NUMBER },
                      revenueSavedGBP: { type: Type.NUMBER },
                      costGBP: { type: Type.NUMBER },
                      netBenefitGBP: { type: Type.NUMBER },
                      confidence: { type: Type.STRING },
                      basis: { type: Type.STRING },
                    },
                    required: [
                      'churnReductionPoints',
                      'revenueSavedGBP',
                      'costGBP',
                      'netBenefitGBP',
                      'confidence',
                      'basis',
                    ],
                  },
                  kpis: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING },
                        baseline: { type: Type.STRING },
                        target: { type: Type.STRING },
                        measurement: { type: Type.STRING },
                        frequency: { type: Type.STRING },
                        reviewDate: { type: Type.STRING },
                      },
                      required: ['name', 'baseline', 'target', 'measurement', 'frequency', 'reviewDate'],
                    },
                  },
                  risksAndDependencies: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                },
                required: [
                  'priority',
                  'title',
                  'why',
                  'channel',
                  'offerGuidance',
                  'steps',
                  'expectedImpact',
                  'kpis',
                  'risksAndDependencies',
                ],
              },
            },
            nextBestAction: { type: Type.STRING },
            complianceNotes: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            assumptions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: [
            'scope',
            'subject',
            'riskTier',
            'churnProbability',
            'headline',
            'rootCauses',
            'actions',
            'nextBestAction',
            'complianceNotes',
            'assumptions',
          ],
        },
      },
    });

    const jsonStr = (response.text || '{}').trim();
    const parsed = JSON.parse(jsonStr);
    return res.json(parsed);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Error in /api/gemini/recommendations:', errorMsg);
    return res.status(500).json({ error: errorMsg, fallback: true });
  }
});

// Behavioral Cluster Persona Synthesis
app.post('/api/gemini/personas', async (req: Request, res: Response) => {
  try {
    const { clusters, model = 'gemini-3.8-flash' } = req.body;
    const ai = getGeminiClient();

    if (!ai) {
      return res.status(503).json({ error: 'Gemini not configured', fallback: true });
    }

    const systemInstruction = `You are a customer segmentation expert for BritConnect UK telecommunications.
Given mathematical cluster summaries (size, churn rate, ARPU, tenure, contract split, usage, complaints), propose an insightful, concise persona name (3 to 5 words, e.g. "Out-of-Contract Bargain Hunters", "Loyal High-Data Professionals") and a two-sentence narrative description for each cluster.
Do NOT invent or alter the numerical metrics. Return clean JSON.`;

    const response = await ai.models.generateContent({
      model,
      contents: `Provide personas for these clusters:\n${JSON.stringify(clusters, null, 2)}`,
      config: {
        systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              clusterId: { type: Type.INTEGER },
              personaName: { type: Type.STRING },
              description: { type: Type.STRING },
              recommendedFocus: { type: Type.STRING },
            },
            required: ['clusterId', 'personaName', 'description', 'recommendedFocus'],
          },
        },
      },
    });

    const parsed = JSON.parse((response.text || '[]').trim());
    return res.json(parsed);
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Error in /api/gemini/personas:', errorMsg);
    return res.status(500).json({ error: errorMsg, fallback: true });
  }
});

// ============================================================================
// Site Dataset Persistence Endpoints (saves uploaded datasets & workspaces)
// ============================================================================

app.get('/api/datasets', async (_req: Request, res: Response) => {
  try {
    const index = await readDatasetIndex();
    return res.json(index);
  } catch (err: unknown) {
    console.error('Error listing site datasets:', err);
    return res.status(500).json({ error: 'Failed to list saved site datasets' });
  }
});

app.get('/api/datasets/active', async (_req: Request, res: Response) => {
  try {
    const index = await readDatasetIndex();
    if (!index.activeDatasetId) {
      return res.json({ activeDatasetId: null, bundle: null });
    }
    const filePath = resolveDatasetFilePath(index.activeDatasetId);
    if (!filePath || !existsSync(filePath)) {
      return res.json({ activeDatasetId: null, bundle: null });
    }
    const compressed = await fs.readFile(filePath);
    const jsonBuf = await gunzipAsync(compressed);
    const bundle = JSON.parse(jsonBuf.toString('utf-8'));
    return res.json({ activeDatasetId: index.activeDatasetId, bundle });
  } catch (err: unknown) {
    console.error('Error reading active site dataset:', err);
    return res.status(500).json({ error: 'Failed to load active site dataset' });
  }
});

app.post('/api/datasets/deactivate', async (_req: Request, res: Response) => {
  try {
    const index = await readDatasetIndex();
    index.activeDatasetId = null;
    await writeDatasetIndex(index);
    return res.json({ ok: true });
  } catch (err: unknown) {
    console.error('Error deactivating active dataset:', err);
    return res.status(500).json({ error: 'Failed to deactivate active dataset' });
  }
});

app.get('/api/datasets/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const filePath = resolveDatasetFilePath(id);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid dataset ID' });
    }
    if (!existsSync(filePath)) {
      return res.status(404).json({ error: 'Dataset not found on site' });
    }
    const compressed = await fs.readFile(filePath);
    const jsonBuf = await gunzipAsync(compressed);
    const bundle = JSON.parse(jsonBuf.toString('utf-8'));
    return res.json({ bundle });
  } catch (err: unknown) {
    console.error('Error reading site dataset:', err);
    return res.status(500).json({ error: 'Failed to load site dataset' });
  }
});

app.post('/api/datasets', async (req: Request, res: Response) => {
  try {
    const { meta, cleanedRows, cleaningReport, models, clusters, campaigns, audiences, setAsActive = true } = req.body || {};

    if (!meta || typeof meta.id !== 'string' || typeof meta.name !== 'string' || !Array.isArray(cleanedRows)) {
      return res.status(400).json({ error: 'Invalid dataset payload. Required: meta.id, meta.name, and cleanedRows array.' });
    }

    const sanitizedId = meta.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    const filePath = resolveDatasetFilePath(sanitizedId);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid dataset ID format' });
    }

    const savedToSiteAt = new Date().toISOString();
    const safeMeta = {
      ...meta,
      id: sanitizedId,
      rowCount: cleanedRows.length,
    };

    const bundle = {
      meta: safeMeta,
      cleanedRows,
      cleaningReport: cleaningReport ?? null,
      models: Array.isArray(models) ? models : [],
      clusters: Array.isArray(clusters) ? clusters : [],
      campaigns: Array.isArray(campaigns) ? campaigns : [],
      audiences: Array.isArray(audiences) ? audiences : [],
      savedToSiteAt,
    };

    const jsonStr = JSON.stringify(bundle);
    const compressed = await gzipAsync(Buffer.from(jsonStr, 'utf-8'));

    ensureDatasetsDir();
    const tmpFile = `${filePath}.tmp_${Date.now()}`;
    await fs.writeFile(tmpFile, compressed);
    await fs.rename(tmpFile, filePath);

    const champion = Array.isArray(models) ? models.find((m: { isChampion?: boolean; name?: string }) => m.isChampion) || models[0] : null;
    const summary: SiteDatasetSummary = {
      id: sanitizedId,
      name: String(safeMeta.name).slice(0, 200),
      version: String(safeMeta.version || 'v1.0').slice(0, 40),
      uploadedAt: String(safeMeta.uploadedAt || savedToSiteAt),
      savedToSiteAt,
      rowCount: cleanedRows.length,
      fileType: String(safeMeta.fileType || 'FILE_UPLOAD').slice(0, 40),
      isDemo: Boolean(safeMeta.isDemo),
      description: safeMeta.description ? String(safeMeta.description).slice(0, 500) : undefined,
      hasTrainedModels: Array.isArray(models) && models.length > 0,
      championModelName: champion?.name ? String(champion.name) : undefined,
      sizeBytes: compressed.length,
    };

    const index = await readDatasetIndex();
    const existingIdx = index.datasets.findIndex((d) => d.id === sanitizedId);
    if (existingIdx >= 0) {
      index.datasets[existingIdx] = summary;
    } else {
      index.datasets.unshift(summary);
    }
    if (setAsActive) {
      index.activeDatasetId = sanitizedId;
    }
    await writeDatasetIndex(index);

    if (setAsActive && !safeMeta.isDemo) {
      await writePermanentSiteSnapshot(jsonStr);
    }

    return res.json({
      ok: true,
      summary,
      activeDatasetId: index.activeDatasetId,
      datasets: index.datasets,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('Error saving dataset to site:', errorMsg);
    return res.status(500).json({ error: errorMsg });
  }
});

app.post('/api/datasets/:id/activate', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const filePath = resolveDatasetFilePath(id);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid dataset ID' });
    }
    if (!existsSync(filePath)) {
      return res.status(404).json({ error: 'Dataset not found on site' });
    }

    const index = await readDatasetIndex();
    index.activeDatasetId = id;
    await writeDatasetIndex(index);

    const compressed = await fs.readFile(filePath);
    const jsonBuf = await gunzipAsync(compressed);
    const bundle = JSON.parse(jsonBuf.toString('utf-8'));

    return res.json({ ok: true, activeDatasetId: id, bundle, datasets: index.datasets });
  } catch (err: unknown) {
    console.error('Error activating site dataset:', err);
    return res.status(500).json({ error: 'Failed to activate site dataset' });
  }
});

app.delete('/api/datasets/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const filePath = resolveDatasetFilePath(id);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid dataset ID' });
    }

    if (existsSync(filePath)) {
      await fs.unlink(filePath);
    }

    const index = await readDatasetIndex();
    index.datasets = index.datasets.filter((d) => d.id !== id);
    if (index.activeDatasetId === id) {
      index.activeDatasetId = index.datasets[0]?.id ?? null;
    }
    await writeDatasetIndex(index);

    return res.json({ ok: true, activeDatasetId: index.activeDatasetId, datasets: index.datasets });
  } catch (err: unknown) {
    console.error('Error deleting site dataset:', err);
    return res.status(500).json({ error: 'Failed to delete site dataset' });
  }
});

// Vite Middleware mounting (dev) or static serving (prod)
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`BritConnect server running on http://localhost:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start BritConnect server:', err);
});
