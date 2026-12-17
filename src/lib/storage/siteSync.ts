import {
  CleanedCustomerRecord,
  CleaningReport,
  TrainedModel,
  BehavioralCluster,
  RetentionCampaign,
  CustomerAudience,
} from '../../types';
import { DatasetMeta } from './db';

export interface SiteDatasetSummary {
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

export interface SiteDatasetBundle {
  meta: DatasetMeta;
  cleanedRows: CleanedCustomerRecord[];
  cleaningReport: CleaningReport | null;
  models: TrainedModel[];
  clusters: BehavioralCluster[];
  campaigns: RetentionCampaign[];
  audiences: CustomerAudience[];
  savedToSiteAt?: string;
}

let cachedDefaultBundle: SiteDatasetBundle | null | undefined;

export async function fetchPermanentSiteBundle(): Promise<SiteDatasetBundle | null> {
  if (cachedDefaultBundle !== undefined) return cachedDefaultBundle;
  try {
    const res = await fetch('/site-data/default-dataset.json', { cache: 'no-cache' });
    if (!res.ok) {
      cachedDefaultBundle = null;
      return null;
    }
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      // Static fallback HTML page if file doesn't exist
      cachedDefaultBundle = null;
      return null;
    }
    const data = (await res.json()) as SiteDatasetBundle;
    if (!data?.meta?.id || !Array.isArray(data.cleanedRows)) {
      cachedDefaultBundle = null;
      return null;
    }
    cachedDefaultBundle = data;
    return data;
  } catch {
    cachedDefaultBundle = null;
    return null;
  }
}

function summarizeBundle(bundle: SiteDatasetBundle): SiteDatasetSummary {
  const champion = bundle.models?.find((m) => m.isChampion) || bundle.models?.[0];
  return {
    id: bundle.meta.id,
    name: bundle.meta.name,
    version: bundle.meta.version || 'v1.0',
    uploadedAt: bundle.meta.uploadedAt,
    savedToSiteAt: bundle.savedToSiteAt || bundle.meta.uploadedAt,
    rowCount: bundle.cleanedRows.length,
    fileType: bundle.meta.fileType || 'FILE_UPLOAD',
    isDemo: Boolean(bundle.meta.isDemo),
    description: bundle.meta.description,
    hasTrainedModels: (bundle.models?.length || 0) > 0,
    championModelName: champion?.name,
    sizeBytes: Math.round(JSON.stringify(bundle).length * 0.2),
  };
}

export async function listSiteDatasets(): Promise<{
  activeDatasetId: string | null;
  datasets: SiteDatasetSummary[];
}> {
  try {
    const res = await fetch('/api/datasets');
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = await res.json();
      if (Array.isArray(json.datasets) && json.datasets.length > 0) {
        return json;
      }
    }
  } catch {
    // Fall back to permanent bundled dataset below
  }

  const def = await fetchPermanentSiteBundle();
  if (def) {
    return {
      activeDatasetId: def.meta.id,
      datasets: [summarizeBundle(def)],
    };
  }
  return { activeDatasetId: null, datasets: [] };
}

export async function fetchActiveSiteDataset(): Promise<{
  activeDatasetId: string | null;
  bundle: SiteDatasetBundle | null;
}> {
  try {
    const res = await fetch('/api/datasets/active');
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = await res.json();
      if (json.bundle) {
        return json;
      }
    }
  } catch {
    // Fall back to permanent bundled dataset below
  }

  const def = await fetchPermanentSiteBundle();
  if (def) {
    return {
      activeDatasetId: def.meta.id,
      bundle: def,
    };
  }
  return { activeDatasetId: null, bundle: null };
}

export async function saveDatasetToSite(
  bundle: SiteDatasetBundle & { setAsActive?: boolean }
): Promise<{
  ok: boolean;
  mode: 'server' | 'browser-fallback';
  summary: SiteDatasetSummary;
  activeDatasetId: string | null;
  datasets: SiteDatasetSummary[];
}> {
  try {
    const res = await fetch('/api/datasets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });

    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      const json = await res.json();
      // Bust default cache so refreshes reflect latest server state
      cachedDefaultBundle = undefined;
      return { ...json, mode: 'server' };
    }

    // If static host returns 404 or 405 for POST /api/datasets, keep local browser IndexedDB persistence gracefully
    if (res.status === 404 || res.status === 405) {
      const summary = summarizeBundle({
        ...bundle,
        savedToSiteAt: new Date().toISOString(),
      });
      return {
        ok: true,
        mode: 'browser-fallback',
        summary,
        activeDatasetId: summary.id,
        datasets: [summary],
      };
    }

    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Failed to save dataset to site (${res.status})`);
  } catch (err) {
    // Only rethrow unexpected server errors (500 etc); handle network/404 gracefully if needed
    if (err instanceof TypeError) {
      const summary = summarizeBundle({
        ...bundle,
        savedToSiteAt: new Date().toISOString(),
      });
      return {
        ok: true,
        mode: 'browser-fallback',
        summary,
        activeDatasetId: summary.id,
        datasets: [summary],
      };
    }
    throw err;
  }
}

export async function activateSiteDataset(datasetId: string): Promise<{
  ok: boolean;
  activeDatasetId: string;
  bundle: SiteDatasetBundle;
  datasets: SiteDatasetSummary[];
}> {
  try {
    const res = await fetch(`/api/datasets/${encodeURIComponent(datasetId)}/activate`, {
      method: 'POST',
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.includes('application/json')) {
      return res.json();
    }
  } catch {
    // Check default bundled fallback
  }

  const def = await fetchPermanentSiteBundle();
  if (def && def.meta.id === datasetId) {
    return {
      ok: true,
      activeDatasetId: def.meta.id,
      bundle: def,
      datasets: [summarizeBundle(def)],
    };
  }
  throw new Error('Failed to load saved dataset from site');
}

export async function deactivateActiveSiteDataset(): Promise<void> {
  try {
    await fetch('/api/datasets/deactivate', { method: 'POST' });
  } catch {
    // Ignore on static hosts
  }
}

export async function deleteSiteDataset(datasetId: string): Promise<{
  ok: boolean;
  activeDatasetId: string | null;
  datasets: SiteDatasetSummary[];
}> {
  const res = await fetch(`/api/datasets/${encodeURIComponent(datasetId)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Failed to delete site dataset (${res.status})`);
  }
  return res.json();
}
