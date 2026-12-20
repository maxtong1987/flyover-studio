import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_GDRIVE_FOLDER_ID = (process.env.FLYOVER_GDRIVE_FOLDER_ID || '').trim();
export const DEFAULT_GDRIVE_FOLDER_LABEL =
  (process.env.FLYOVER_GDRIVE_FOLDER_LABEL || '').trim() || 'Google Drive';
export const DEFAULT_GDRIVE_CACHE_DIR =
  process.env.FLYOVER_GDRIVE_CACHE_DIR || path.resolve(__dirname, '../.gdrive-cache');
export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;
const ACTIVITY_EXT_RE = /\.(tcx|gpx)$/i;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

export function isValidDriveId(id) {
  return typeof id === 'string' && DRIVE_ID_RE.test(id.trim());
}

export function isActivityFilename(name) {
  return ACTIVITY_EXT_RE.test(String(name || '').trim());
}

/**
 * Returns true when a CLI input string explicitly refers to Google Drive
 * (a drive.google.com URL, gdrive: URI, or the literal "gdrive" alias).
 */
export function isExplicitDriveInput(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return false;
  if (s === 'gdrive' || s.startsWith('gdrive:')) return true;
  return /^https?:\/\/(?:drive|docs)\.google\.com\//i.test(s);
}

/**
 * Parses a Google Drive file/folder URL, gdrive: URI, or raw Drive ID.
 */
export function parseDriveRef(rawInput, { defaultFolderId = DEFAULT_GDRIVE_FOLDER_ID } = {}) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed || trimmed === 'gdrive' || trimmed === 'gdrive:latest' || trimmed === 'gdrive://latest') {
    const folderId = String(defaultFolderId || '').trim();
    if (!isValidDriveId(folderId)) {
      throw Object.assign(
        new Error(
          'No default Google Drive folder configured. Set FLYOVER_GDRIVE_FOLDER_ID or pass a Google Drive link or ID.'
        ),
        { statusCode: 400, code: 'GDRIVE_NOT_CONFIGURED' }
      );
    }
    return { kind: 'folder', id: folderId, isDefault: true };
  }

  const gdriveFolderMatch = /^gdrive:(?:\/\/)?folder[:/]([A-Za-z0-9_-]{10,128})\/?$/i.exec(trimmed);
  if (gdriveFolderMatch) {
    return { kind: 'folder', id: gdriveFolderMatch[1], isDefault: false };
  }

  const gdriveFileMatch = /^gdrive:(?:\/\/)?file[:/]([A-Za-z0-9_-]{10,128})\/?$/i.exec(trimmed);
  if (gdriveFileMatch) {
    return { kind: 'file', id: gdriveFileMatch[1], isDefault: false };
  }

  const gdriveBareMatch = /^gdrive:(?:\/\/)?([A-Za-z0-9_-]{10,128})\/?$/i.exec(trimmed);
  if (gdriveBareMatch) {
    return { kind: 'unknown', id: gdriveBareMatch[1], isDefault: false };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      throw Object.assign(new Error(`Invalid Google Drive URL: "${trimmed}"`), { statusCode: 400 });
    }
    if (!/(?:^|\.)(?:drive|docs)\.google\.com$/i.test(parsedUrl.hostname)) {
      throw Object.assign(new Error(`Unsupported URL host "${parsedUrl.hostname}". Expected drive.google.com.`), {
        statusCode: 400
      });
    }

    const folderMatch = /\/folders\/([A-Za-z0-9_-]{10,128})/i.exec(parsedUrl.pathname);
    if (folderMatch) {
      return { kind: 'folder', id: folderMatch[1], isDefault: false };
    }

    const fileMatch = /\/(?:file\/)?d\/([A-Za-z0-9_-]{10,128})/i.exec(parsedUrl.pathname);
    if (fileMatch) {
      return { kind: 'file', id: fileMatch[1], isDefault: false };
    }

    const queryId = parsedUrl.searchParams.get('id');
    if (isValidDriveId(queryId)) {
      return { kind: 'unknown', id: queryId.trim(), isDefault: false };
    }

    throw Object.assign(new Error(`Could not extract a Google Drive file or folder ID from "${trimmed}"`), {
      statusCode: 400
    });
  }

  if (isValidDriveId(trimmed)) {
    return { kind: 'unknown', id: trimmed, isDefault: false };
  }

  throw Object.assign(
    new Error(`Invalid Google Drive reference "${trimmed}". Paste a drive.google.com file/folder link or Drive ID.`),
    { statusCode: 400 }
  );
}

/**
 * Filters a Drive listing down to .tcx/.gpx activity files sorted newest-first.
 */
export function sortActivityFilesNewestFirst(rawFiles) {
  if (!Array.isArray(rawFiles)) return [];
  return rawFiles
    .filter(
      (item) =>
        item &&
        typeof item.id === 'string' &&
        item.mimeType !== DRIVE_FOLDER_MIME &&
        isActivityFilename(item.name)
    )
    .map((item) => ({
      id: item.id,
      name: String(item.name),
      mimeType: item.mimeType || 'application/xml',
      modifiedTime: item.modifiedTime || null,
      size: item.size !== undefined && item.size !== null ? Number(item.size) || null : null
    }))
    .sort((a, b) => {
      const ta = a.modifiedTime ? Date.parse(a.modifiedTime) : Number.NaN;
      const tb = b.modifiedTime ? Date.parse(b.modifiedTime) : Number.NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) {
        return tb - ta;
      }
      if (Number.isFinite(tb) && !Number.isFinite(ta)) return 1;
      if (Number.isFinite(ta) && !Number.isFinite(tb)) return -1;
      return b.name.localeCompare(a.name);
    });
}

function normalizeGdriveCliError(err, context) {
  if (err?.code === 'ENOENT') {
    return Object.assign(
      new Error('Google Drive CLI (`gdrive`) is not installed on this host.'),
      { statusCode: 503, code: 'GDRIVE_CLI_MISSING' }
    );
  }
  const detail = String(err?.stderr || err?.stdout || err?.message || '').trim();
  if (/needs authentication|no credentials|not signed in|unauthorized|401/i.test(detail)) {
    return Object.assign(
      new Error(`Google Drive authentication required to ${context}. Sign in to the Google Drive plugin and retry.`),
      { statusCode: 401, code: 'GDRIVE_AUTH_REQUIRED' }
    );
  }
  if (/404|not found|file not found/i.test(detail)) {
    return Object.assign(new Error(`Google Drive item not found while attempting to ${context}.`), {
      statusCode: 404,
      code: 'GDRIVE_NOT_FOUND'
    });
  }
  if (/403|forbidden|permission/i.test(detail)) {
    return Object.assign(new Error(`Google Drive permission denied while attempting to ${context}.`), {
      statusCode: 403,
      code: 'GDRIVE_FORBIDDEN'
    });
  }
  return Object.assign(
    new Error(`Google Drive error while attempting to ${context}: ${detail || 'unknown error'}`),
    { statusCode: 502 }
  );
}

async function defaultRunGdrive(args) {
  return execFile('gdrive', args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 45000
  });
}

function extractDispositionFilename(headerVal, fallbackId) {
  const header = String(headerVal || '');
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header);
  if (utf8Match) {
    try {
      const cleaned = path.basename(decodeURIComponent(utf8Match[1])).replace(/[\r\n]/g, '');
      if (cleaned && cleaned !== '.' && cleaned !== '..') return cleaned;
    } catch {
      // fall through
    }
  }
  const quotedMatch = /filename="([^"]+)"/i.exec(header) || /filename=([^;\s]+)/i.exec(header);
  if (quotedMatch) {
    const cleaned = path.basename(quotedMatch[1]).replace(/[\r\n]/g, '');
    if (cleaned && cleaned !== '.' && cleaned !== '..') return cleaned;
  }
  return `${fallbackId}.tcx`;
}

async function downloadPublicDriveFile(fileId, fetchImpl) {
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('Google Drive CLI (`gdrive`) is unavailable and HTTP fetch is disabled.'), {
      statusCode: 503
    });
  }
  const url = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
  const res = await fetchImpl(url, { redirect: 'follow' });
  if (!res.ok) {
    throw Object.assign(
      new Error(`Public Google Drive download failed (${res.status}). Sign in via gdrive CLI for private files.`),
      { statusCode: res.status === 404 ? 404 : 502 }
    );
  }
  const xml = await res.text();
  if (Buffer.byteLength(xml, 'utf8') > MAX_DOWNLOAD_BYTES) {
    throw Object.assign(new Error('Downloaded Google Drive file exceeds 50 MB limit'), { statusCode: 413 });
  }
  const trimmed = xml.trimStart();
  if (!trimmed.startsWith('<') || /^<!doctype\s+html|^<html/i.test(trimmed)) {
    throw Object.assign(
      new Error('Google Drive file is not publicly downloadable as XML. Use an authenticated gdrive CLI session.'),
      { statusCode: 401 }
    );
  }
  const name = extractDispositionFilename(res.headers?.get?.('content-disposition'), fileId);
  return {
    id: fileId,
    name,
    mimeType: 'application/xml',
    modifiedTime: null,
    size: Buffer.byteLength(xml, 'utf8'),
    xml
  };
}

function isFallbackableDriveError(err) {
  return err?.code === 'GDRIVE_CLI_MISSING' || err?.code === 'GDRIVE_AUTH_REQUIRED';
}

async function readDiskJson(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeDiskJson(filePath, data) {
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch {
    // Disk cache writes are best-effort
  }
}

export function createGdriveClient({
  runGdrive = defaultRunGdrive,
  fetchImpl = globalThis.fetch,
  cacheDir = DEFAULT_GDRIVE_CACHE_DIR,
  defaultFolderId = DEFAULT_GDRIVE_FOLDER_ID,
  defaultFolderLabel = DEFAULT_GDRIVE_FOLDER_LABEL,
  folderTtlMs = 30_000,
  fileTtlMs = 5 * 60_000
} = {}) {
  const normalizedDefaultFolderId = String(defaultFolderId || '').trim();
  const normalizedDefaultFolderLabel = String(defaultFolderLabel || '').trim() || 'Google Drive';
  const folderCache = new Map();
  const fileCache = new Map();

  const folderIndexPath = (folderId) => (cacheDir ? path.join(cacheDir, 'folders', `${folderId}.json`) : null);
  const cachedFileXmlPath = (fileId) => (cacheDir ? path.join(cacheDir, 'files', `${fileId}.xml`) : null);
  const cachedFileMetaPath = (fileId) => (cacheDir ? path.join(cacheDir, 'files', `${fileId}.json`) : null);

  async function readDiskFolderListing(folderId) {
    const idxPath = folderIndexPath(folderId);
    if (!idxPath) return null;
    const saved = await readDiskJson(idxPath);
    if (!saved || !Array.isArray(saved.files)) return null;
    return {
      folderId: saved.folderId || folderId,
      folderName:
        saved.folderName || (folderId === normalizedDefaultFolderId ? normalizedDefaultFolderLabel : folderId),
      files: sortActivityFilesNewestFirst(saved.files),
      source: 'cache'
    };
  }

  async function readDiskFile(fileId, fallbackMeta = null) {
    const xmlPath = cachedFileXmlPath(fileId);
    if (!xmlPath) return null;
    try {
      const [xml, stat, diskMeta] = await Promise.all([
        fsp.readFile(xmlPath, 'utf8'),
        fsp.stat(xmlPath),
        readDiskJson(cachedFileMetaPath(fileId))
      ]);
      const meta = diskMeta || fallbackMeta || {};
      return {
        id: fileId,
        name: String(meta.name || `${fileId}.tcx`),
        mimeType: meta.mimeType || 'application/xml',
        modifiedTime: meta.modifiedTime || null,
        size: stat.size,
        xml,
        source: 'cache'
      };
    } catch {
      return null;
    }
  }

  async function writeDiskFile(entry) {
    const xmlPath = cachedFileXmlPath(entry.id);
    const metaPath = cachedFileMetaPath(entry.id);
    if (!xmlPath || !metaPath) return;
    try {
      await fsp.mkdir(path.dirname(xmlPath), { recursive: true });
      await fsp.writeFile(xmlPath, entry.xml, 'utf8');
      await writeDiskJson(metaPath, {
        id: entry.id,
        name: entry.name,
        mimeType: entry.mimeType,
        modifiedTime: entry.modifiedTime,
        size: entry.size
      });
    } catch {
      // Best-effort cache write
    }
  }

  async function runJsonCommand(args, context) {
    try {
      const { stdout } = await runGdrive(args);
      return JSON.parse(stdout || 'null');
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw Object.assign(new Error(`Invalid JSON from gdrive CLI while attempting to ${context}`), {
          statusCode: 502
        });
      }
      throw normalizeGdriveCliError(err, context);
    }
  }

  async function getInfo(itemId) {
    return runJsonCommand(['readonly', 'info', itemId, '--json'], `inspect ${itemId}`);
  }

  async function listFolder(folderRef = normalizedDefaultFolderId, { refresh = false } = {}) {
    const parsed = parseDriveRef(folderRef, { defaultFolderId: normalizedDefaultFolderId });
    const folderId = parsed.id;
    const now = Date.now();
    const cached = !refresh ? folderCache.get(folderId) : null;
    if (cached && now - cached.fetchedAt < folderTtlMs) {
      return cached.value;
    }

    let rawList;
    try {
      rawList = await runJsonCommand(['readonly', 'ls', folderId, '--json'], `list folder ${folderId}`);
    } catch (err) {
      if (isFallbackableDriveError(err)) {
        const diskListing = await readDiskFolderListing(folderId);
        if (diskListing) {
          folderCache.set(folderId, { fetchedAt: now, value: diskListing });
          return diskListing;
        }
      }
      throw err;
    }

    const files = sortActivityFilesNewestFirst(rawList);

    let folderName = folderId === normalizedDefaultFolderId ? normalizedDefaultFolderLabel : folderId;
    try {
      const info = await getInfo(folderId);
      if (info?.name) folderName = String(info.name);
    } catch {
      // Keep fallback folder label if metadata lookup fails
    }

    const value = { folderId, folderName, files, source: 'live' };
    folderCache.set(folderId, { fetchedAt: now, value });
    const idxPath = folderIndexPath(folderId);
    if (idxPath) {
      await writeDiskJson(idxPath, { folderId, folderName, files, syncedAt: new Date(now).toISOString() });
    }
    return value;
  }

  async function downloadFileById(fileId, { knownMeta = null, refresh = false } = {}) {
    if (!isValidDriveId(fileId)) {
      throw Object.assign(new Error(`Invalid Google Drive file ID "${fileId}"`), { statusCode: 400 });
    }

    let meta = knownMeta;
    if (!meta) {
      try {
        meta = await getInfo(fileId);
      } catch (err) {
        if (isFallbackableDriveError(err)) {
          const diskFolder = await readDiskFolderListing(fileId);
          if (diskFolder) {
            return loadLatestFromFolder(fileId, { refresh });
          }
          const diskFile = await readDiskFile(fileId);
          if (diskFile) return diskFile;
          return downloadPublicDriveFile(fileId, fetchImpl);
        }
        throw err;
      }
    }

    if (meta?.mimeType === DRIVE_FOLDER_MIME) {
      return loadLatestFromFolder(fileId, { refresh });
    }

    const cacheKey = `${fileId}:${meta?.modifiedTime || ''}`;
    const now = Date.now();
    const cached = !refresh ? fileCache.get(cacheKey) : null;
    if (cached && now - cached.fetchedAt < fileTtlMs) {
      return cached.value;
    }

    const tmpPath = path.join(os.tmpdir(), `flyover-gdrive-${crypto.randomUUID()}.xml`);
    try {
      try {
        await runGdrive(['readonly', 'download', fileId, '--out', tmpPath]);
      } catch (err) {
        const normErr = normalizeGdriveCliError(err, `download file ${fileId}`);
        if (isFallbackableDriveError(normErr)) {
          const diskFile = await readDiskFile(fileId, meta);
          if (diskFile) {
            fileCache.set(cacheKey, { fetchedAt: now, value: diskFile });
            return diskFile;
          }
          return downloadPublicDriveFile(fileId, fetchImpl);
        }
        throw normErr;
      }

      const stat = await fsp.stat(tmpPath);
      if (stat.size > MAX_DOWNLOAD_BYTES) {
        throw Object.assign(new Error('Google Drive file exceeds 50 MB limit'), { statusCode: 413 });
      }
      const xml = await fsp.readFile(tmpPath, 'utf8');
      const value = {
        id: fileId,
        name: String(meta?.name || `${fileId}.tcx`),
        mimeType: meta?.mimeType || 'application/xml',
        modifiedTime: meta?.modifiedTime || null,
        size: stat.size,
        xml,
        source: 'live'
      };
      fileCache.set(cacheKey, { fetchedAt: now, value });
      await writeDiskFile(value);
      return value;
    } finally {
      await fsp.unlink(tmpPath).catch(() => {});
    }
  }

  async function loadLatestFromFolder(folderRef = normalizedDefaultFolderId, { refresh = false } = {}) {
    const listing = await listFolder(folderRef, { refresh });
    if (listing.files.length === 0) {
      throw Object.assign(
        new Error(`No .tcx or .gpx files found in Google Drive folder "${listing.folderName}".`),
        { statusCode: 404 }
      );
    }
    const latest = listing.files[0];
    const downloaded = await downloadFileById(latest.id, { knownMeta: latest, refresh });
    return {
      ...downloaded,
      folderId: listing.folderId,
      folderName: listing.folderName,
      files: listing.files
    };
  }

  async function loadRef(rawRef, { refresh = false } = {}) {
    const parsed = parseDriveRef(rawRef, { defaultFolderId: normalizedDefaultFolderId });
    if (parsed.kind === 'folder') {
      return loadLatestFromFolder(parsed.id, { refresh });
    }
    return downloadFileById(parsed.id, { refresh });
  }

  return {
    defaultFolderId: normalizedDefaultFolderId,
    defaultFolderLabel: normalizedDefaultFolderLabel,
    listFolder,
    downloadFileById,
    loadLatestFromFolder,
    loadRef
  };
}
