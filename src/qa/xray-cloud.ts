import { deflateRawSync } from 'node:zlib';

export type XrayFeatureScenario = { scenario_id: string; title: string; feature: string };
export type XrayImportResult = { status: 'completed' | 'ambiguous' | 'failed'; test_keys: string[]; summary: string };

function crc32(data: Buffer): number {
  let crc = 0xffff_ffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0);
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

/** Small ZIP writer for the one-file-per-scenario Xray feature import payload. */
export function zipXrayFeatures(features: readonly XrayFeatureScenario[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const item of features) {
    const name = Buffer.from(`${item.scenario_id.replace(/[^A-Za-z0-9._-]/g, '_')}.feature`);
    const raw = Buffer.from(item.feature, 'utf8');
    const compressed = deflateRawSync(raw);
    const crc = crc32(raw);
    const header = Buffer.alloc(30 + name.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    name.copy(header, 30);
    local.push(header, compressed);
    const entry = Buffer.alloc(46 + name.length);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    name.copy(entry, 46);
    central.push(entry);
    offset += header.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(features.length, 8);
  end.writeUInt16LE(features.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralDirectory, end]);
}

function issueKeys(value: unknown): string[] {
  const keys = new Set<string>();
  const visit = (item: unknown, depth: number): void => {
    if (depth > 5 || keys.size >= 101) return;
    if (typeof item === 'string') {
      if (/^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/.test(item)) keys.add(item);
    } else if (Array.isArray(item)) {
      for (const child of item.slice(0, 200)) visit(child, depth + 1);
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item as Record<string, unknown>).slice(0, 100)) {
        if (/^(key|issuekey)$/i.test(key) && typeof child === 'string' && /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*$/.test(child)) keys.add(child);
        else if (typeof child === 'object' || Array.isArray(child)) visit(child, depth + 1);
      }
    }
  };
  visit(value, 0);
  return [...keys].slice(0, 100);
}

export class XrayCloudPublisher {
  constructor(private readonly input: {
    endpoint: string;
    client_id?: string;
    api_key?: string;
    fetcher?: typeof fetch;
  }) {}

  async importFeatures(projectKey: string, sourceIssueKey: string, features: readonly XrayFeatureScenario[]): Promise<XrayImportResult> {
    if (!this.input.client_id || !this.input.api_key) return { status: 'failed', test_keys: [], summary: 'Xray Cloud client ID or API key is not configured.' };
    const fetcher = this.input.fetcher ?? globalThis.fetch;
    const base = new URL(this.input.endpoint);
    if (base.protocol !== 'https:' || base.hostname !== 'xray.cloud.getxray.app') return { status: 'failed', test_keys: [], summary: 'Configured Xray endpoint is not an approved Xray Cloud origin.' };
    let token: string;
    try {
      const response = await fetcher(new URL('/api/v2/authenticate', base), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: this.input.client_id, client_secret: this.input.api_key }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return { status: 'failed', test_keys: [], summary: `Xray Cloud authentication failed with HTTP ${response.status}.` };
      const text = await response.text();
      if (text.length > 20_000) return { status: 'failed', test_keys: [], summary: 'Xray Cloud authentication returned an oversized response.' };
      const body: unknown = JSON.parse(text);
      token = typeof body === 'string' ? body : body && typeof body === 'object' && typeof (body as Record<string, unknown>).token === 'string' ? (body as { token: string }).token : '';
      if (!token || token.length > 20_000) return { status: 'failed', test_keys: [], summary: 'Xray Cloud authentication response did not contain a valid token.' };
    } catch {
      return { status: 'failed', test_keys: [], summary: 'Xray Cloud authentication could not be completed.' };
    }

    try {
      const form = new FormData();
      form.append('file', new Blob([Uint8Array.from(zipXrayFeatures(features))], { type: 'application/zip' }), 'umb-qa-features.zip');
      const endpoint = new URL('/api/v2/import/feature', base);
      endpoint.searchParams.set('projectKey', projectKey);
      // Xray's feature importer associates each scenario with its @REQ_ tag and
      // updates a repeat import with the same stable feature/scenario identity.
      const response = await fetcher(endpoint, {
        method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      if (text.length > 1_000_000) return { status: response.ok ? 'ambiguous' : 'failed', test_keys: [], summary: 'Xray Cloud returned an oversized feature import response.' };
      if (!response.ok) return { status: response.status === 401 || response.status === 403 ? 'failed' : 'ambiguous', test_keys: [], summary: `Xray Cloud feature import returned HTTP ${response.status}; the result will not be replayed automatically.` };
      let payload: unknown;
      try { payload = text ? JSON.parse(text) : undefined; } catch { payload = text; }
      const keys = issueKeys(payload).filter(key => key !== sourceIssueKey);
      if (keys.length !== features.length) return { status: 'ambiguous', test_keys: keys, summary: 'Xray accepted the import, but its response did not prove that one Test was created or updated for every scenario.' };
      return { status: 'completed', test_keys: keys, summary: `Xray imported ${features.length} Cucumber scenario Test(s) into project ${projectKey}.` };
    } catch {
      return { status: 'ambiguous', test_keys: [], summary: 'Xray feature import outcome is unknown; the request will not be replayed automatically.' };
    }
  }
}
