import { NextRequest, NextResponse } from 'next/server';

const PROJECT_ID = 'project-0e53c6ec-a59b-40b4-a2f';
const BUCKET = 'project-0e53c6ec-a59b-40b4-a2f.firebasestorage.app';
const API_KEY = process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'AIzaSyA_Dva3n8qrtjH8C1Mu2qne_MBYVnFkO_k';
const METADATA_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const GCS_BASE = `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o`;
const MAX_PATHS = 200;
const CONCURRENCY = 20;

let cachedToken: { value: string; expiresAt: number } | null = null;

async function getGcpToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch(METADATA_URL, { headers: { 'Metadata-Flavor': 'Google' } });
  if (!res.ok) throw new Error(`metadata server ${res.status}`);
  const { access_token, expires_in } = await res.json() as { access_token: string; expires_in: number };
  cachedToken = { value: access_token, expiresAt: Date.now() + expires_in * 1000 };
  return access_token;
}

async function isAdmin(idToken: string): Promise<boolean> {
  const lookup = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  if (!lookup.ok) return false;
  const uid = (await lookup.json()).users?.[0]?.localId as string | undefined;
  if (!uid) return false;
  const doc = await fetch(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${uid}`,
    { headers: { Authorization: `Bearer ${idToken}` } },
  );
  if (!doc.ok) return false;
  return (await doc.json()).fields?.isAdmin?.booleanValue === true;
}

async function deleteFile(token: string, path: string): Promise<number | null> {
  const url = `${GCS_BASE}/${encodeURIComponent(path)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const meta = await fetch(url, { headers });
  if (meta.status === 404) return null;
  if (!meta.ok) throw new Error(`GET ${meta.status}: ${await meta.text()}`);
  const size = parseInt((await meta.json()).size || '0', 10);
  const del = await fetch(url, { method: 'DELETE', headers });
  if (!del.ok && del.status !== 404) throw new Error(`DELETE ${del.status}: ${await del.text()}`);
  return size;
}

export async function POST(req: NextRequest) {
  const idToken = req.headers.get('Authorization')?.replace(/^Bearer /, '');
  if (!idToken || !(await isAdmin(idToken))) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 403 });
  }

  const { paths } = (await req.json()) as { paths: string[] };
  if (!Array.isArray(paths) || paths.length > MAX_PATHS) {
    return NextResponse.json({ error: `Enviar entre 0 y ${MAX_PATHS} rutas` }, { status: 400 });
  }
  if (!paths.every(p => typeof p === 'string' && p.startsWith('users/'))) {
    return NextResponse.json({ error: 'Ruta invalida' }, { status: 400 });
  }

  let token: string;
  try {
    token = await getGcpToken();
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }

  let deleted = 0, errors = 0, totalBytes = 0;
  let firstError: string | null = null;
  for (let i = 0; i < paths.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(paths.slice(i, i + CONCURRENCY).map(p => deleteFile(token, p)));
    for (const r of results) {
      if (r.status === 'fulfilled') { if (r.value !== null) { deleted++; totalBytes += r.value; } }
      else { errors++; firstError ??= String(r.reason); }
    }
  }

  if (errors > 0) console.error('clean-storage first error:', firstError);
  return NextResponse.json({ deleted, totalBytes, errors, firstError });
}
