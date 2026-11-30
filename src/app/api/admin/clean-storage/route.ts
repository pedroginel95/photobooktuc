import { NextRequest, NextResponse } from 'next/server';

const BUCKET = 'project-0e53c6ec-a59b-40b4-a2f.firebasestorage.app';
const METADATA_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const GCS_BASE = 'https://storage.googleapis.com/storage/v1/b';

async function getGcpToken(): Promise<string> {
  const res = await fetch(METADATA_URL, { headers: { 'Metadata-Flavor': 'Google' } });
  if (!res.ok) throw new Error('metadata server unavailable');
  const { access_token } = await res.json() as { access_token: string };
  return access_token;
}

async function deleteGcsFile(token: string, path: string): Promise<number> {
  const encoded = encodeURIComponent(path);
  // Leer tamaño antes de borrar
  const metaRes = await fetch(`${GCS_BASE}/${BUCKET}/o/${encoded}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const size = metaRes.ok ? parseInt((await metaRes.json()).size || '0', 10) : 0;
  // Borrar
  const delRes = await fetch(`${GCS_BASE}/${BUCKET}/o/${encoded}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!delRes.ok && delRes.status !== 404) throw new Error(`DELETE ${delRes.status}`);
  return size;
}

export async function POST(req: NextRequest) {
  try {
    const token = await getGcpToken();
    const { paths } = (await req.json()) as { paths: string[] };
    if (!Array.isArray(paths) || paths.length === 0) {
      return NextResponse.json({ deleted: 0, totalBytes: 0, errors: 0 });
    }

    let deleted = 0, errors = 0, totalBytes = 0;
    const results = await Promise.allSettled(paths.map((p) => deleteGcsFile(token, p)));
    for (const r of results) {
      if (r.status === 'fulfilled') { deleted++; totalBytes += r.value; }
      else errors++;
    }

    return NextResponse.json({ deleted, totalBytes, errors });
  } catch (err) {
    console.error('clean-storage error:', err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
