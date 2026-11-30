import { NextRequest, NextResponse } from 'next/server';
import { adminStorage, adminAuth, adminDb } from '@/lib/firebase-admin';

const BUCKET = 'project-0e53c6ec-a59b-40b4-a2f.firebasestorage.app';

export async function POST(req: NextRequest) {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const token = authHeader.slice(7);
    const decoded = await adminAuth.verifyIdToken(token);

    const userDoc = await adminDb.doc(`users/${decoded.uid}`).get();
    if (!userDoc.data()?.isAdmin) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { paths } = (await req.json()) as { paths: string[] };
    if (!Array.isArray(paths) || paths.length === 0) {
      return NextResponse.json({ deleted: 0, totalBytes: 0, errors: 0 });
    }

    const bucket = adminStorage.bucket(BUCKET);
    let deleted = 0, errors = 0, totalBytes = 0;

    const results = await Promise.allSettled(
      paths.map(async (path) => {
        const file = bucket.file(path);
        const [meta] = await file.getMetadata().catch(() => [null]);
        const size = meta?.size ? parseInt(meta.size as string, 10) : 0;
        await file.delete();
        return size;
      })
    );

    for (const r of results) {
      if (r.status === 'fulfilled') {
        deleted++;
        totalBytes += r.value;
      } else {
        errors++;
      }
    }

    return NextResponse.json({ deleted, totalBytes, errors });
  } catch (err) {
    console.error('clean-storage error:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
