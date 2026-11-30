'use client';

import React, { useEffect, useState } from 'react';
import {
  collection, onSnapshot, query, orderBy,
  doc, setDoc, deleteDoc, updateDoc, deleteField, Timestamp
} from 'firebase/firestore';
import { ref, uploadBytesResumable, getDownloadURL, deleteObject, getMetadata } from 'firebase/storage';
import { db, storage } from '@/lib/firebase';
import Link from 'next/link';
import {
  Briefcase, Plus, FileText, Trash2, ExternalLink,
  Circle, CheckCircle2, DollarSign, UploadCloud, X, StickyNote, ArrowLeft,
  Pencil, Save, Clock, Search, Calendar, Download
} from 'lucide-react';

interface PrintJob {
  id: string;
  name: string;
  photobookType: string;
  notes: string;
  pdfUrl: string;
  pdfFilename: string;
  pdfStoragePath?: string;
  status: 'pending' | 'done' | 'paid';
  createdAt?: { seconds: number };
  statusUpdatedAt?: { seconds: number };
  doneAt?: { seconds: number };   // fecha en que pasó a "Realizado"
  paidAt?: { seconds: number };   // fecha en que pasó a "Cobrado"
  pages?: number;                 // páginas del archivo total (incluye la tapa)
  costOverride?: number;          // costo total forzado (trabajos especiales)
}

// Fecha corta dd/mm/aa a partir de un Timestamp de Firestore.
function fmtStatusDate(ts?: { seconds: number }) {
  if (!ts?.seconds) return '';
  const d = new Date(ts.seconds * 1000);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(2);
  return `${dd}/${mm}/${yy}`;
}

type JobStatus = 'pending' | 'done' | 'paid';

const STATUS_LABEL: Record<JobStatus, string> = {
  pending: 'Pendiente',
  done: 'Realizado',
  paid: 'Cobrado',
};

const STATUS_COLOR: Record<JobStatus, { color: string; border: string; chipBg: string }> = {
  pending: { color: '#b45309', border: 'rgba(245,158,11,0.35)', chipBg: 'rgba(245,158,11,0.15)' },
  done:    { color: '#1d4ed8', border: 'rgba(59,130,246,0.35)', chipBg: 'rgba(59,130,246,0.15)' },
  paid:    { color: '#15803d', border: 'rgba(34,197,94,0.35)',  chipBg: 'rgba(34,197,94,0.15)'  },
};

const PHOTOBOOK_TYPES = [
  'A4 Tapa Dura Anillado',
  'A5 Tapa Dura Anillado',
  'A4 Tapa Dura Encuadernado',
  'A5 Tapa Dura Encuadernado',
  'A3 Tapa Dura Encuadernado',
  'A4 Tapa Blanda',
  'A5 Tapa Blanda',
  'Cuadro 30x40',
];

// Valor centinela para "trabajo manual": habilita un campo de texto libre.
const MANUAL_OPTION = '__manual__';

// Corte de precios: desde el 11/11/2026 00:00 ART (UTC-3) = 03:00 UTC se usan precios V2.
const PRICE_V2_SECS = Date.UTC(2026, 10, 11, 3, 0, 0) / 1000;

// Precios V1 (hasta el 10/11/2026 inclusive)
const COVER_COST_V1: Record<string, number> = {
  'A4 Tapa Blanda': 6500,
  'A5 Tapa Blanda': 4500,
  'A4 Tapa Dura Anillado': 8500,
  'A5 Tapa Dura Anillado': 5000,
  'A4 Tapa Dura Encuadernado': 18500,
  'A4 Tapa Dura': 8500,
  'A5 Tapa Dura': 5000,
};
const pageRateV1 = (type: string) => (type.includes('A4') ? 500 : type.includes('A5') ? 300 : 0);

// Precios V2 (desde el 11/11/2026)
const COVER_COST_V2: Record<string, number> = {
  'A5 Tapa Blanda': 5500,
  'A4 Tapa Blanda': 8000,
  'A5 Tapa Dura Anillado': 6500,
  'A4 Tapa Dura Anillado': 10500,
  'A5 Tapa Dura Encuadernado': 15000,
  'A4 Tapa Dura Encuadernado': 22000,
  'A3 Tapa Dura Encuadernado': 32000,
  'A4 Tapa Dura': 10500,
  'A5 Tapa Dura': 6500,
};
const pageRateV2 = (type: string) => {
  if (type.startsWith('A3+')) return 1700;
  if (type.includes('A3')) return 1200;
  if (type.includes('A4')) return 600;
  if (type.includes('A5')) return 350;
  return 0;
};

// El archivo total incluye 2 páginas de tapa que no se cuentan como impresión.
const COVER_PAGES = 2;
// Costo fijo del cuadro (no es un libro con tapa/páginas).
const CUADRO_COST = 1500;

type CostParts = { tapa: number; pages: number; total: number; kind: 'book' | 'cuadro' | 'other' };

// Desglose de costo de un trabajo: tapa + páginas.
function costBreakdown(job: PrintJob): CostParts {
  const v2 = (job.createdAt?.seconds ?? 0) >= PRICE_V2_SECS;
  const coverTable = v2 ? COVER_COST_V2 : COVER_COST_V1;
  const pRate = v2 ? pageRateV2 : pageRateV1;

  const cover = coverTable[job.photobookType];
  if (cover !== undefined) {
    // Redondeamos por si algún dato viejo quedó con decimales.
    const printable = Math.max(0, Math.round(job.pages || 0) - COVER_PAGES);
    const pagesCost = printable * pRate(job.photobookType);
    return { tapa: cover, pages: pagesCost, total: cover + pagesCost, kind: 'book' };
  }
  if (job.photobookType === 'Cuadro 30x40') {
    return { tapa: 0, pages: 0, total: CUADRO_COST, kind: 'cuadro' };
  }
  if (v2 && job.photobookType === 'A3+ Ilustración 300') {
    const sheets = Math.max(0, Math.round(job.pages || 0));
    const pagesCost = sheets * 1700;
    return { tapa: 0, pages: pagesCost, total: pagesCost, kind: 'book' };
  }
  return { tapa: 0, pages: 0, total: 0, kind: 'other' };
}

// Total efectivo: el forzado si existe, si no el desglose por tapa + páginas.
function jobTotal(job: PrintJob): number {
  if (typeof job.costOverride === 'number' && Number.isFinite(job.costOverride)) return job.costOverride;
  return costBreakdown(job).total;
}

const fmtMoney = (n: number) => '$' + Math.round(n).toLocaleString('es-AR');

export default function AdminJobsPanel() {
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  // Vista: trabajos o costos
  const [view, setView] = useState<'jobs' | 'costs'>('jobs');
  // Buscador por nombre (cliente)
  const [searchJob, setSearchJob] = useState('');
  // Filtro de la sección de costos
  const [costDateField, setCostDateField] = useState<'done' | 'paid'>('paid');
  const [costFrom, setCostFrom] = useState('');
  const [costTo, setCostTo] = useState('');
  const [onlyForced, setOnlyForced] = useState(false);

  // Formulario
  const [name, setName] = useState('');
  const [photobookType, setPhotobookType] = useState('');
  const [manualType, setManualType] = useState('');
  const [pages, setPages] = useState('');
  const [notes, setNotes] = useState('');
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  // Limpieza de PDFs viejos
  const [cleaning, setCleaning] = useState(false);
  const [cleanResult, setCleanResult] = useState<string | null>(null);

  // Edición de un trabajo existente
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editType, setEditType] = useState('');
  const [editManualType, setEditManualType] = useState('');
  const [editPages, setEditPages] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  useEffect(() => {
    const q = query(collection(db, 'printJobs'), orderBy('createdAt', 'desc'));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list: PrintJob[] = [];
        snapshot.forEach((d) => {
          list.push({ id: d.id, ...d.data() } as PrintJob);
        });
        setJobs(list);
        setLoading(false);
      },
      (err) => {
        console.error('Error fetching jobs:', err);
        setLoading(false);
      }
    );
    return () => unsubscribe();
  }, []);

  const resetForm = () => {
    setName('');
    setPhotobookType('');
    setManualType('');
    setPages('');
    setNotes('');
    setPdfFile(null);
    setUploadProgress(0);
    setError('');
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!name.trim()) {
      setError('El nombre del trabajo es obligatorio.');
      return;
    }
    // Tipo efectivo: si es manual, usar el texto libre; si no, la opción del desplegable.
    const finalType = photobookType === MANUAL_OPTION ? manualType.trim() : photobookType;
    if (!finalType) {
      setError(photobookType === MANUAL_OPTION
        ? 'Escribí el tipo de trabajo manual.'
        : 'Elegí un tipo de libro.');
      return;
    }

    setCreating(true);
    try {
      const jobId = Date.now().toString() + '-' + Math.floor(Math.random() * 1000);

      let pdfUrl = '';
      let pdfFilename = '';
      let pdfStoragePath = '';

      // Subir PDF si hay
      if (pdfFile) {
        pdfFilename = pdfFile.name;
        pdfStoragePath = `printJobs/${jobId}/${pdfFilename}`;
        const storageRef = ref(storage, pdfStoragePath);
        const uploadTask = uploadBytesResumable(storageRef, pdfFile);

        await new Promise<void>((resolve, reject) => {
          uploadTask.on('state_changed',
            (snapshot) => {
              const progress = (snapshot.bytesTransferred / snapshot.totalBytes) * 100;
              setUploadProgress(progress);
            },
            (err) => reject(err),
            async () => {
              pdfUrl = await getDownloadURL(uploadTask.snapshot.ref);
              resolve();
            }
          );
        });
      }

      // Crear documento
      const pagesNum = parseInt(pages, 10);
      await setDoc(doc(db, 'printJobs', jobId), {
        name: name.trim(),
        photobookType: finalType,
        notes: notes.trim(),
        pages: isNaN(pagesNum) ? 0 : pagesNum,
        pdfUrl,
        pdfFilename,
        pdfStoragePath,
        status: 'pending',
        createdAt: Timestamp.now(),
      });

      resetForm();
    } catch (err) {
      console.error('Error creando trabajo:', err);
      setError('Hubo un error al crear el trabajo. Revisá las reglas de Firebase.');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (job: PrintJob) => {
    if (!confirm(`¿Eliminar el trabajo "${job.name}"?\n\nEsta acción no se puede deshacer.`)) return;
    setDeletingId(job.id);
    try {
      // Borrar PDF de Storage si existe
      if (job.pdfStoragePath) {
        try {
          await deleteObject(ref(storage, job.pdfStoragePath));
        } catch {
          // Si no existe, continuar
        }
      }
      await deleteDoc(doc(db, 'printJobs', job.id));
    } catch (err) {
      console.error('Error eliminando trabajo:', err);
      alert('No se pudo eliminar el trabajo.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleChangeStatus = async (jobId: string, newStatus: JobStatus) => {
    try {
      const now = Timestamp.now();
      const data: Record<string, unknown> = { status: newStatus, statusUpdatedAt: now };
      // Registrar la fecha de cuando entra a Realizado / Cobrado.
      if (newStatus === 'done') data.doneAt = now;
      if (newStatus === 'paid') data.paidAt = now;
      await updateDoc(doc(db, 'printJobs', jobId), data);
    } catch (err) {
      console.error('Error actualizando estado:', err);
    }
  };

  const handleUpdateCost = async (jobId: string, value: number) => {
    try {
      await updateDoc(doc(db, 'printJobs', jobId), { costOverride: value });
    } catch (err) {
      console.error('Error actualizando costo:', err);
      alert('No se pudo guardar el costo.');
    }
  };

  // Descarga directa del PDF (sin abrirlo). Usa el proxy interno para forzar
  // la descarga y evitar CORS con Firebase Storage.
  const handleDownloadPdf = async (job: PrintJob) => {
    if (!job.pdfUrl) return;
    setDownloadingId(job.id);
    try {
      const res = await fetch(`/api/proxy?url=${encodeURIComponent(job.pdfUrl)}`);
      if (!res.ok) throw new Error('No se pudo obtener el archivo');
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = job.pdfFilename || `${job.name || 'trabajo'}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objUrl);
    } catch (err) {
      console.error('Error descargando el PDF:', err);
      alert('No se pudo descargar el PDF. Probá de nuevo.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleUpdatePages = async (jobId: string, value: number) => {
    try {
      await updateDoc(doc(db, 'printJobs', jobId), { pages: Math.max(0, Math.round(value)) });
    } catch (err) {
      console.error('Error actualizando páginas:', err);
      alert('No se pudo guardar la cantidad de páginas.');
    }
  };

  const handleClearOverride = async (jobId: string) => {
    try {
      await updateDoc(doc(db, 'printJobs', jobId), { costOverride: deleteField() });
    } catch (err) {
      console.error('Error quitando el costo forzado:', err);
      alert('No se pudo volver al cálculo automático.');
    }
  };

  // Mapa de nombres viejos ("A4/A5 Tapa Dura") a los nuevos ("...Anillado"),
  // usado al editar un trabajo cargado antes del rename.
  const RENAME_MAP: Record<string, string> = {
    'A4 Tapa Dura': 'A4 Tapa Dura Anillado',
    'A5 Tapa Dura': 'A5 Tapa Dura Anillado',
  };

  const startEdit = (job: PrintJob) => {
    setEditingId(job.id);
    setEditName(job.name);
    // Mapear nombres viejos (Tapa Dura) a los nuevos (Anillado) al editar.
    const mappedType = RENAME_MAP[job.photobookType] || job.photobookType;
    // Si el tipo es uno de los preset usamos el desplegable; si no, modo manual.
    const isPreset = PHOTOBOOK_TYPES.includes(mappedType);
    setEditType(isPreset ? mappedType : MANUAL_OPTION);
    setEditManualType(isPreset ? '' : mappedType);
    setEditPages(job.pages != null ? String(job.pages) : '');
    setEditNotes(job.notes || '');
  };

  const cancelEdit = () => {
    setEditingId(null);
  };

  const saveEdit = async (jobId: string) => {
    if (!editName.trim()) {
      alert('El nombre del trabajo es obligatorio.');
      return;
    }
    const finalType = editType === MANUAL_OPTION ? editManualType.trim() : editType;
    if (!finalType) {
      alert(editType === MANUAL_OPTION ? 'Escribí el tipo de trabajo manual.' : 'Elegí un tipo de libro.');
      return;
    }
    setSavingEdit(true);
    try {
      const pagesNum = parseInt(editPages, 10);
      await updateDoc(doc(db, 'printJobs', jobId), {
        name: editName.trim(),
        photobookType: finalType,
        pages: isNaN(pagesNum) ? 0 : pagesNum,
        notes: editNotes.trim(),
      });
      setEditingId(null);
    } catch (err) {
      console.error('Error editando trabajo:', err);
      alert('No se pudieron guardar los cambios.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleCleanOldPdfs = async () => {
    const cutoffSecs = Date.now() / 1000 - 90 * 24 * 60 * 60;
    const toClean = jobs.filter(j => (j.createdAt?.seconds ?? 0) < cutoffSecs && j.pdfStoragePath);
    if (toClean.length === 0) {
      setCleanResult('No hay PDFs de más de 3 meses para borrar.');
      return;
    }
    if (!window.confirm(`Se van a borrar ${toClean.length} PDF${toClean.length !== 1 ? 's' : ''} de trabajos con más de 3 meses. Los registros se conservan. ¿Continuar?`)) return;
    setCleaning(true);
    setCleanResult(null);
    let deleted = 0;
    let errors = 0;
    let totalBytes = 0;
    for (const job of toClean) {
      try {
        const fileRef = ref(storage, job.pdfStoragePath!);
        const meta = await getMetadata(fileRef).catch(() => null);
        if (meta?.size) totalBytes += meta.size;
        await deleteObject(fileRef);
        await updateDoc(doc(db, 'printJobs', job.id), {
          pdfUrl: deleteField(),
          pdfFilename: deleteField(),
          pdfStoragePath: deleteField(),
        });
        deleted++;
      } catch {
        errors++;
      }
    }
    const mb = (totalBytes / 1024 / 1024).toFixed(1);
    setCleanResult(`${deleted} PDF${deleted !== 1 ? 's' : ''} eliminado${deleted !== 1 ? 's' : ''} (${mb} MB liberados)${errors > 0 ? ` — ${errors} no se pudo${errors !== 1 ? 'eron' : ''} borrar` : '.'}`);
    setCleaning(false);
  };

  // Buscador por nombre del trabajo (cliente).
  const searchTerm = searchJob.trim().toLowerCase();
  const visibleJobs = searchTerm
    ? jobs.filter(j => (j.name || '').toLowerCase().includes(searchTerm))
    : jobs;

  const grouped: Record<JobStatus, PrintJob[]> = {
    pending: visibleJobs.filter(j => (j.status || 'pending') === 'pending'),
    done:    visibleJobs.filter(j => j.status === 'done'),
    paid:    visibleJobs.filter(j => j.status === 'paid'),
  };

  // ── Sección de costos: filtrar por ESTADO ACTUAL del trabajo ──
  // Un trabajo cuenta SOLO en su último estado: si está Cobrado no aparece en
  // "Realizado" (aunque conserve su fecha de realizado). Así no se duplica.
  const targetStatus: JobStatus = costDateField === 'done' ? 'done' : 'paid';
  const jobDateSec = (j: PrintJob): number | undefined => {
    if ((j.status || 'pending') !== targetStatus) return undefined;
    const ts = costDateField === 'done' ? j.doneAt : j.paidAt;
    // Si no tiene la fecha registrada, usamos la del último cambio de estado.
    return ts?.seconds ?? j.statusUpdatedAt?.seconds;
  };
  const costFromTs = costFrom ? new Date(costFrom + 'T00:00:00').getTime() / 1000 : 0;
  const costToTs = costTo ? new Date(costTo + 'T23:59:59').getTime() / 1000 : Infinity;
  const costJobs = jobs
    .filter(j => {
      const sec = jobDateSec(j);
      if (sec === undefined) return false;
      if (sec < costFromTs || sec > costToTs) return false;
      if (searchTerm && !(j.name || '').toLowerCase().includes(searchTerm)) return false;
      if (onlyForced && !(typeof j.costOverride === 'number')) return false;
      return true;
    })
    .sort((a, b) => (jobDateSec(b) || 0) - (jobDateSec(a) || 0));
  const costTotal = costJobs.reduce((sum, j) => sum + jobTotal(j), 0);

  // Tipo efectivo para validar el formulario (manual usa el texto libre).
  const effectiveType = photobookType === MANUAL_OPTION ? manualType.trim() : photobookType;
  const formInvalid = creating || !name.trim() || !effectiveType;

  // Estilos de la tabla de costos
  const costTh: React.CSSProperties = { padding: '0.6rem 0.7rem', fontWeight: 700, color: 'var(--text-muted)', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
  const costTd: React.CSSProperties = { padding: '0.55rem 0.7rem', whiteSpace: 'nowrap' };
  const costFilterInput: React.CSSProperties = { padding: '0.5rem 0.6rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontSize: '0.85rem', cursor: 'pointer' };

  return (
    <div>
      <div style={{ marginBottom: '2rem' }}>
        <Link href="/admin" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', color: 'var(--text-muted)', marginBottom: '1rem', textDecoration: 'none' }}>
          <ArrowLeft size={16} /> Volver al Directorio
        </Link>
        <h2 style={{ fontSize: '2rem', fontWeight: 700, marginBottom: '0.3rem', display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
          <Briefcase size={28} color="#4338ca" /> Gestión de Imprenta
        </h2>
        <p style={{ color: 'var(--text-muted)' }}>Creá y gestioná los trabajos asignados a la imprenta.</p>
      </div>

      {/* ── Tabs: Trabajos / Costos ── */}
      <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.75rem', backgroundColor: 'var(--surface)', padding: '0.4rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', width: 'fit-content' }}>
        {([['jobs', 'Trabajos', <Briefcase size={16} key="b" />], ['costs', 'Costos', <DollarSign size={16} key="d" />]] as const).map(([key, label, icon]) => (
          <button
            key={key}
            onClick={() => setView(key as 'jobs' | 'costs')}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: '0.5rem',
              padding: '0.55rem 1.15rem', borderRadius: 'var(--radius)', fontWeight: 600,
              fontSize: '0.9rem', cursor: 'pointer', border: 'none',
              backgroundColor: view === key ? 'var(--primary)' : 'transparent',
              color: view === key ? 'white' : 'var(--text-muted)',
            }}
          >
            {icon} {label}
          </button>
        ))}
      </div>

      {/* ── Mantenimiento: limpiar PDFs viejos ── */}
      <div style={{ marginBottom: '1.75rem', padding: '0.85rem 1.1rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--surface)', display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: '200px' }}>
          <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: 'var(--foreground)' }}>Limpiar PDFs viejos</p>
          <p style={{ margin: '0.15rem 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>Borra los archivos PDF de trabajos con más de 3 meses. Los registros se conservan.</p>
        </div>
        {cleanResult && (
          <span style={{ fontSize: '0.82rem', color: cleanResult.includes('no se pudo') ? '#ef4444' : '#15803d', fontWeight: 500 }}>{cleanResult}</span>
        )}
        <button
          onClick={handleCleanOldPdfs}
          disabled={cleaning || loading}
          style={{ padding: '0.5rem 1rem', borderRadius: 'var(--radius)', border: '1px solid rgba(239,68,68,0.4)', backgroundColor: 'rgba(239,68,68,0.07)', color: '#dc2626', fontSize: '0.82rem', fontWeight: 600, cursor: cleaning || loading ? 'not-allowed' : 'pointer', opacity: cleaning || loading ? 0.6 : 1, whiteSpace: 'nowrap' }}
        >
          {cleaning ? 'Borrando...' : 'Limpiar PDFs'}
        </button>
      </div>

      {view === 'jobs' && (
      <>
      {/* ── Formulario crear trabajo ── */}
      <div style={{
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius)',
        padding: '1.5rem',
        marginBottom: '2.5rem',
      }}>
        <h3 style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '1rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <Plus size={18} /> Nuevo trabajo
        </h3>

        {error && (
          <div style={{ backgroundColor: 'rgba(239,68,68,0.1)', color: '#ef4444', padding: '0.7rem 1rem', borderRadius: 'var(--radius)', marginBottom: '1rem', border: '1px solid rgba(239,68,68,0.3)', fontSize: '0.875rem' }}>
            {error}
          </div>
        )}

        <form onSubmit={handleCreate}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem', marginBottom: '1rem' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>Nombre del trabajo *</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="ej. Boda Marta y Juan"
                required
                style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)' }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>Tipo de libro *</label>
              <select
                value={photobookType}
                onChange={(e) => setPhotobookType(e.target.value)}
                required
                style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', cursor: 'pointer' }}
              >
                <option value="">— Elegí un producto —</option>
                {PHOTOBOOK_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                <option value={MANUAL_OPTION}>✏️ Trabajo manual (otro)</option>
              </select>

              {photobookType === MANUAL_OPTION && (
                <input
                  type="text"
                  value={manualType}
                  onChange={(e) => setManualType(e.target.value)}
                  placeholder="Escribí el tipo de trabajo"
                  autoFocus
                  style={{ width: '100%', marginTop: '0.5rem', padding: '0.6rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)' }}
                />
              )}
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>Páginas del archivo total</label>
              <input
                type="number"
                min={0}
                step={1}
                value={pages}
                onChange={(e) => setPages(e.target.value)}
                placeholder="ej. 30"
                style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)' }}
              />
              <span style={{ display: 'block', fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>Incluye las 2 páginas de tapa. Para libros; el cuadro no la usa.</span>
            </div>
          </div>

          <div style={{ marginBottom: '1rem' }}>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                <StickyNote size={12} /> Notas para la imprenta
              </span>
            </label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Indicaciones, particularidades del trabajo, fecha de entrega, etc."
              rows={3}
              style={{ width: '100%', padding: '0.6rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontFamily: 'inherit', resize: 'vertical' }}
            />
          </div>

          <div style={{ marginBottom: '1.25rem' }}>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                <FileText size={12} /> Archivo PDF (opcional)
              </span>
            </label>
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.6rem',
              padding: '0.6rem 0.85rem',
              borderRadius: 'var(--radius)',
              border: '1px dashed var(--border)',
              backgroundColor: 'var(--background)',
            }}>
              <UploadCloud size={18} color="var(--text-muted)" />
              <input
                type="file"
                accept="application/pdf"
                onChange={(e) => setPdfFile(e.target.files?.[0] || null)}
                style={{ flex: 1, color: 'var(--foreground)', fontSize: '0.85rem' }}
              />
              {pdfFile && (
                <button
                  type="button"
                  onClick={() => setPdfFile(null)}
                  style={{
                    background: 'rgba(239,68,68,0.1)',
                    color: '#ef4444',
                    border: '1px solid rgba(239,68,68,0.3)',
                    borderRadius: '50%',
                    width: '24px',
                    height: '24px',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                  title="Quitar archivo"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            {creating && pdfFile && uploadProgress > 0 && uploadProgress < 100 && (
              <div style={{ marginTop: '0.5rem' }}>
                <div style={{ height: '6px', backgroundColor: 'var(--border)', borderRadius: '3px', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${uploadProgress}%`, backgroundColor: 'var(--primary)', transition: 'width 0.2s' }} />
                </div>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{Math.round(uploadProgress)}% subido</span>
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={formInvalid}
            style={{
              backgroundColor: 'var(--primary)',
              color: 'white',
              border: 'none',
              padding: '0.7rem 1.5rem',
              borderRadius: 'var(--radius)',
              fontWeight: 600,
              cursor: formInvalid ? 'not-allowed' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.5rem',
              opacity: formInvalid ? 0.7 : 1,
            }}
          >
            <Plus size={16} /> {creating ? 'Creando...' : 'Crear trabajo'}
          </button>
        </form>
      </div>

      {/* ── Listado de trabajos por estado ── */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.25rem', paddingBottom: '0.75rem', borderBottom: '1px solid var(--border)' }}>
        <h3 style={{ fontSize: '1.25rem', fontWeight: 700, margin: 0 }}>
          Trabajos ({visibleJobs.length})
        </h3>
        <div style={{ position: 'relative', minWidth: '240px' }}>
          <Search size={15} style={{ position: 'absolute', left: '0.65rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
          <input
            type="text"
            placeholder="Buscar por cliente..."
            value={searchJob}
            onChange={(e) => setSearchJob(e.target.value)}
            style={{ width: '100%', padding: '0.5rem 0.75rem 0.5rem 2rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--surface)', color: 'var(--foreground)', fontSize: '0.9rem' }}
          />
        </div>
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-muted)' }}>Cargando trabajos...</div>
      ) : jobs.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '3rem', backgroundColor: 'var(--surface)', borderRadius: 'var(--radius)', border: '1px solid var(--border)' }}>
          <Briefcase size={48} style={{ margin: '0 auto 1rem', opacity: 0.4 }} />
          <p style={{ color: 'var(--text-muted)' }}>Todavía no creaste ningún trabajo.</p>
        </div>
      ) : visibleJobs.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '3rem', backgroundColor: 'var(--surface)', borderRadius: 'var(--radius)', border: '1px solid var(--border)', color: 'var(--text-muted)' }}>
          Sin resultados para “{searchJob}”.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem' }}>
          {(['pending', 'done', 'paid'] as JobStatus[]).map((s) => {
            const list = grouped[s];
            if (list.length === 0) return null;
            const colors = STATUS_COLOR[s];
            const icon = s === 'pending' ? <Circle size={14} /> : s === 'done' ? <CheckCircle2 size={14} /> : <DollarSign size={14} />;
            return (
              <div key={s}>
                <h4 style={{
                  fontSize: '0.85rem',
                  fontWeight: 700,
                  color: colors.color,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                  marginBottom: '0.75rem',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.4rem',
                }}>
                  {icon} {STATUS_LABEL[s]} ({list.length})
                </h4>
                <div style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))' }}>
                  {list.map((job) => (
                    <div key={job.id} style={{
                      backgroundColor: 'var(--surface)',
                      border: `1px solid ${colors.border}`,
                      borderRadius: 'var(--radius)',
                      padding: '1rem 1.1rem',
                    }}>
                      {editingId === job.id ? (
                        /* ── Modo edición ── */
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Nombre del trabajo *</label>
                            <input
                              type="text"
                              value={editName}
                              onChange={(e) => setEditName(e.target.value)}
                              style={{ width: '100%', padding: '0.5rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontSize: '0.85rem' }}
                            />
                          </div>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Tipo de libro *</label>
                            <select
                              value={editType}
                              onChange={(e) => setEditType(e.target.value)}
                              style={{ width: '100%', padding: '0.5rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontSize: '0.85rem', cursor: 'pointer' }}
                            >
                              <option value="">— Elegí un producto —</option>
                              {PHOTOBOOK_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                              <option value={MANUAL_OPTION}>✏️ Trabajo manual (otro)</option>
                            </select>
                            {editType === MANUAL_OPTION && (
                              <input
                                type="text"
                                value={editManualType}
                                onChange={(e) => setEditManualType(e.target.value)}
                                placeholder="Escribí el tipo de trabajo"
                                autoFocus
                                style={{ width: '100%', marginTop: '0.4rem', padding: '0.5rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontSize: '0.85rem' }}
                              />
                            )}
                          </div>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Páginas del archivo total</label>
                            <input
                              type="number"
                              min={0}
                              step={1}
                              value={editPages}
                              onChange={(e) => setEditPages(e.target.value)}
                              placeholder="ej. 30 (incluye la tapa)"
                              style={{ width: '100%', padding: '0.5rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontSize: '0.85rem' }}
                            />
                          </div>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.7rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Notas para la imprenta</label>
                            <textarea
                              value={editNotes}
                              onChange={(e) => setEditNotes(e.target.value)}
                              rows={3}
                              style={{ width: '100%', padding: '0.5rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)', fontFamily: 'inherit', fontSize: '0.85rem', resize: 'vertical' }}
                            />
                          </div>
                          <div style={{ display: 'flex', gap: '0.4rem', justifyContent: 'flex-end' }}>
                            <button
                              onClick={cancelEdit}
                              disabled={savingEdit}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.45rem 0.8rem', borderRadius: 'var(--radius)', backgroundColor: 'var(--background)', color: 'var(--foreground)', border: '1px solid var(--border)', fontWeight: 500, fontSize: '0.78rem', cursor: savingEdit ? 'not-allowed' : 'pointer' }}
                            >
                              <X size={13} /> Cancelar
                            </button>
                            <button
                              onClick={() => saveEdit(job.id)}
                              disabled={savingEdit}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.45rem 0.8rem', borderRadius: 'var(--radius)', backgroundColor: 'var(--primary)', color: 'white', border: 'none', fontWeight: 600, fontSize: '0.78rem', cursor: savingEdit ? 'not-allowed' : 'pointer', opacity: savingEdit ? 0.7 : 1 }}
                            >
                              <Save size={13} /> {savingEdit ? 'Guardando...' : 'Guardar'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        /* ── Vista normal ── */
                        <>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem', marginBottom: '0.5rem' }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <h5 style={{ fontSize: '0.95rem', fontWeight: 700, marginBottom: '0.2rem' }}>{job.name}</h5>
                              <span style={{ fontSize: '0.7rem', color: '#b45309', backgroundColor: 'rgba(245,158,11,0.12)', padding: '0.1rem 0.5rem', borderRadius: '999px', fontWeight: 600 }}>
                                📖 {job.photobookType}
                              </span>
                            </div>
                            <div style={{ display: 'flex', gap: '0.3rem', flexShrink: 0 }}>
                              <button
                                onClick={() => startEdit(job)}
                                style={{
                                  background: 'rgba(59,130,246,0.08)',
                                  color: '#1d4ed8',
                                  border: '1px solid rgba(59,130,246,0.25)',
                                  borderRadius: 'var(--radius)',
                                  padding: '0.3rem 0.5rem',
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                }}
                                title="Editar trabajo"
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                onClick={() => handleDelete(job)}
                                disabled={deletingId === job.id}
                                style={{
                                  background: 'rgba(239,68,68,0.08)',
                                  color: '#ef4444',
                                  border: '1px solid rgba(239,68,68,0.25)',
                                  borderRadius: 'var(--radius)',
                                  padding: '0.3rem 0.5rem',
                                  cursor: deletingId === job.id ? 'not-allowed' : 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  opacity: deletingId === job.id ? 0.6 : 1,
                                }}
                                title="Eliminar trabajo"
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>

                          {job.notes && (
                            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.4rem', whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>{job.notes}</p>
                          )}

                          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.75rem', alignItems: 'center' }}>
                            {job.pdfUrl && (
                              <a
                                href={job.pdfUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.3rem',
                                  padding: '0.35rem 0.65rem',
                                  borderRadius: 'var(--radius)',
                                  backgroundColor: 'rgba(59,130,246,0.1)',
                                  color: '#1d4ed8',
                                  border: '1px solid rgba(59,130,246,0.3)',
                                  fontSize: '0.72rem',
                                  fontWeight: 600,
                                  textDecoration: 'none',
                                }}
                              >
                                <FileText size={11} /> PDF <ExternalLink size={10} style={{ opacity: 0.6 }} />
                              </a>
                            )}

                            {job.pdfUrl && (
                              <button
                                onClick={() => handleDownloadPdf(job)}
                                disabled={downloadingId === job.id}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '0.3rem',
                                  padding: '0.35rem 0.65rem',
                                  borderRadius: 'var(--radius)',
                                  backgroundColor: '#1d4ed8',
                                  color: 'white',
                                  border: 'none',
                                  fontSize: '0.72rem',
                                  fontWeight: 600,
                                  cursor: downloadingId === job.id ? 'not-allowed' : 'pointer',
                                  opacity: downloadingId === job.id ? 0.7 : 1,
                                }}
                                title="Descargar el PDF directamente"
                              >
                                <Download size={11} /> {downloadingId === job.id ? 'Descargando...' : 'Descargar'}
                              </button>
                            )}

                            <select
                              value={job.status || 'pending'}
                              onChange={(e) => handleChangeStatus(job.id, e.target.value as JobStatus)}
                              style={{
                                marginLeft: 'auto',
                                padding: '0.3rem 0.55rem',
                                borderRadius: 'var(--radius)',
                                border: `1px solid ${colors.border}`,
                                backgroundColor: colors.chipBg,
                                color: colors.color,
                                fontSize: '0.72rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                              }}
                            >
                              <option value="pending">⚪ Pendiente</option>
                              <option value="done">✅ Realizado</option>
                              <option value="paid">💵 Cobrado</option>
                            </select>
                          </div>

                          {job.statusUpdatedAt && (
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.5rem' }}>
                              <Clock size={11} /> Estado actualizado: {fmtStatusDate(job.statusUpdatedAt)}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      </>
      )}

      {view === 'costs' && (
        <div>
          {/* Filtros de costos */}
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: '1rem', flexWrap: 'wrap', marginBottom: '1.5rem' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>Filtrar por fecha de</label>
              <select value={costDateField} onChange={(e) => setCostDateField(e.target.value as 'done' | 'paid')} style={costFilterInput}>
                <option value="paid">Cobrado (finalizado)</option>
                <option value="done">Realizado</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>Desde</label>
              <input type="date" value={costFrom} onChange={(e) => setCostFrom(e.target.value)} style={{ ...costFilterInput, cursor: 'text' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)', marginBottom: '0.3rem' }}>Hasta</label>
              <input type="date" value={costTo} onChange={(e) => setCostTo(e.target.value)} style={{ ...costFilterInput, cursor: 'text' }} />
            </div>
            {(costFrom || costTo) && (
              <button onClick={() => { setCostFrom(''); setCostTo(''); }} style={{ padding: '0.5rem 0.9rem', borderRadius: 'var(--radius)', border: '1px solid var(--border)', backgroundColor: 'var(--surface)', color: 'var(--foreground)', fontWeight: 500, fontSize: '0.85rem', cursor: 'pointer' }}>
                Limpiar
              </button>
            )}
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.82rem', color: onlyForced ? '#b45309' : 'var(--text-muted)', cursor: 'pointer', userSelect: 'none', padding: '0.5rem 0' }}>
              <input type="checkbox" checked={onlyForced} onChange={(e) => setOnlyForced(e.target.checked)} style={{ width: '15px', height: '15px', cursor: 'pointer', accentColor: '#b45309' }} />
              Solo forzados
            </label>
            <div style={{ marginLeft: 'auto', textAlign: 'right' }}>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>Costo total ({costJobs.length} trabajo{costJobs.length !== 1 ? 's' : ''})</div>
              <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#ef4444' }}>{fmtMoney(costTotal)}</div>
            </div>
          </div>

          {costJobs.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '3rem', backgroundColor: 'var(--surface)', borderRadius: 'var(--radius)', border: '1px solid var(--border)', color: 'var(--text-muted)' }}>
              <Calendar size={40} style={{ margin: '0 auto 1rem', opacity: 0.4 }} />
              No hay trabajos con fecha de {costDateField === 'done' ? 'realizado' : 'cobrado'} en este período.
            </div>
          ) : (
            <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem', minWidth: '820px' }}>
                <thead>
                  <tr style={{ backgroundColor: 'var(--surface)', textAlign: 'left' }}>
                    {['Cliente / Trabajo', 'Producto', 'Realizado', 'Cobrado', 'Págs.', 'Tapa', 'Páginas', 'Total', 'Estado'].map((h) => (
                      <th key={h} style={costTh}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {costJobs.map((job) => {
                    const st = (job.status || 'pending') as JobStatus;
                    const sc = STATUS_COLOR[st];
                    const forced = typeof job.costOverride === 'number';
                    const parts = costBreakdown(job);
                    const isBook = parts.kind === 'book';
                    return (
                      <tr key={job.id} style={{ borderBottom: '1px solid var(--border)' }}>
                        <td style={{ ...costTd, fontWeight: 600 }}>{job.name}</td>
                        <td style={costTd}>{job.photobookType}</td>
                        <td style={costTd}>{job.doneAt ? fmtStatusDate(job.doneAt) : '—'}</td>
                        <td style={costTd}>{job.paidAt ? fmtStatusDate(job.paidAt) : '—'}</td>
                        <td style={costTd}>
                          {isBook ? (
                            <input
                              type="number"
                              min={0}
                              step={1}
                              key={`pages-${job.id}-${job.pages ?? ''}`}
                              defaultValue={job.pages ?? ''}
                              placeholder="—"
                              onBlur={(e) => {
                                const v = parseInt(e.target.value, 10);
                                if (!isNaN(v) && v !== (job.pages || 0)) handleUpdatePages(job.id, v);
                              }}
                              title="Páginas del archivo total (incluye las 2 de la tapa)"
                              style={{ width: '62px', padding: '0.3rem 0.4rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--background)', color: 'var(--foreground)' }}
                            />
                          ) : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                        </td>
                        <td style={costTd}>{isBook ? fmtMoney(parts.tapa) : '—'}</td>
                        <td style={costTd}>{isBook ? fmtMoney(parts.pages) : '—'}</td>
                        <td style={costTd}>
                          <span style={{ color: 'var(--text-muted)', marginRight: '0.2rem' }}>$</span>
                          <input
                            type="number"
                            key={`total-${job.id}-${job.costOverride ?? ''}-${job.pages ?? ''}`}
                            defaultValue={jobTotal(job)}
                            onBlur={(e) => {
                              const v = Number(e.target.value);
                              if (!isNaN(v) && v !== jobTotal(job)) handleUpdateCost(job.id, v);
                            }}
                            title={forced ? 'Total forzado' : 'Total calculado (tapa + páginas). Editalo para forzarlo.'}
                            style={{ width: '92px', padding: '0.3rem 0.4rem', borderRadius: '6px', border: `1px solid ${forced ? 'rgba(245,158,11,0.55)' : 'var(--border)'}`, backgroundColor: 'var(--background)', color: 'var(--foreground)', fontWeight: 600 }}
                          />
                          {forced && (
                            <button
                              onClick={() => handleClearOverride(job.id)}
                              title="Volver al cálculo automático (tapa + páginas)"
                              style={{ marginLeft: '0.3rem', fontSize: '0.62rem', fontWeight: 700, color: '#b45309', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}
                            >
                              forzado ✕
                            </button>
                          )}
                        </td>
                        <td style={costTd}>
                          <span style={{ fontSize: '0.72rem', fontWeight: 600, padding: '0.15rem 0.55rem', borderRadius: '999px', color: sc.color, backgroundColor: sc.chipBg, border: `1px solid ${sc.border}` }}>
                            {STATUS_LABEL[st]}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.9rem', lineHeight: 1.5 }}>
            Cálculo: <b>tapa + páginas</b>. Tapa (fija): A4 Dura Anillado {fmtMoney(8500)} · A5 Dura Anillado {fmtMoney(5000)} · A4 Dura Encuadernado {fmtMoney(18500)} · A4 Blanda {fmtMoney(6500)} · A5 Blanda {fmtMoney(4500)}.
            Páginas = (páginas del archivo − 2 de la tapa) × {fmtMoney(500)} en A4 / {fmtMoney(300)} en A5. Cuadro 30x40: {fmtMoney(1500)} fijo.
            Cargá las páginas en cada fila (o al crear el trabajo). Podés editar el Total para forzarlo en casos especiales.
          </p>
        </div>
      )}
    </div>
  );
}
