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

export async function listSiteDatasets(): Promise<{
  activeDatasetId: string | null;
  datasets: SiteDatasetSummary[];
}> {
  const res = await fetch('/api/datasets');
  if (!res.ok) {
    throw new Error(`Failed to list saved site datasets (${res.status})`);
  }
  return res.json();
}

export async function fetchActiveSiteDataset(): Promise<{
  activeDatasetId: string | null;
  bundle: SiteDatasetBundle | null;
}> {
  const res = await fetch('/api/datasets/active');
  if (!res.ok) {
    throw new Error(`Failed to load active site dataset (${res.status})`);
  }
  return res.json();
}

export async function saveDatasetToSite(
  bundle: SiteDatasetBundle & { setAsActive?: boolean }
): Promise<{
  ok: boolean;
  summary: SiteDatasetSummary;
  activeDatasetId: string | null;
  datasets: SiteDatasetSummary[];
}> {
  const res = await fetch('/api/datasets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bundle),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Failed to save dataset to site (${res.status})`);
  }
  return res.json();
}

export async function activateSiteDataset(datasetId: string): Promise<{
  ok: boolean;
  activeDatasetId: string;
  bundle: SiteDatasetBundle;
  datasets: SiteDatasetSummary[];
}> {
  const res = await fetch(`/api/datasets/${encodeURIComponent(datasetId)}/activate`, {
    method: 'POST',
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `Failed to load saved dataset (${res.status})`);
  }
  return res.json();
}

export async function deactivateActiveSiteDataset(): Promise<void> {
  await fetch('/api/datasets/deactivate', { method: 'POST' });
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
