import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { MoodleClient } from '../client/moodle-client.js';
import type { CourseSection } from '../types/moodle.js';

export interface CourseFileDescriptor {
  courseId: number;
  sectionName: string;
  moduleId: number;
  moduleName: string;
  modname: string;
  filename: string;
  filepath: string;
  fileurl: string;
  filesize?: number;
  mimetype?: string;
  timemodified?: number;
}

export interface DownloadManifestEntry {
  filename: string;
  savedFilename: string;
  moduleId: number;
  filepath: string;
  sha256: string;
  filesize: number;
  timemodified?: number;
  downloadedAt: string;
}

export interface DownloadManifest {
  courseId: number;
  updatedAt: string;
  files: Record<string, DownloadManifestEntry>;
}

export interface FileDownloadResult {
  filename: string;
  savedPath: string;
  status: 'downloaded' | 'skipped_unchanged' | 'saved_new_version' | 'failed';
  sha256?: string;
  filesize?: number;
  error?: string;
}

const DEFAULT_MAX_FILE_BYTES = 250 * 1024 * 1024; // 250 MiB

export function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  return base || 'archivo_moodle';
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function computeFileSha256(filePath: string): Promise<string | undefined> {
  try {
    const buf = await fs.readFile(filePath);
    return sha256Hex(buf);
  } catch {
    return undefined;
  }
}

export class DownloadManager {
  constructor(
    private readonly client: MoodleClient,
    private readonly defaultDownloadDir: string
  ) {}

  public validateSameHost(fileUrl: string): void {
    const baseHost = new URL(this.client.baseUrl).host.toLowerCase();
    const targetUrl = new URL(fileUrl);
    if (targetUrl.host.toLowerCase() !== baseHost) {
      throw new Error(
        `Bloqueado por seguridad: el archivo apunta a un host externo (${targetUrl.host}), distinto al Moodle configurado (${baseHost}).`
      );
    }
  }

  public async listCourseFiles(courseId: number): Promise<CourseFileDescriptor[]> {
    const sections = await this.client.call<CourseSection[]>('core_course_get_contents', {
      courseid: courseId,
    });

    const files: CourseFileDescriptor[] = [];
    for (const section of sections || []) {
      if (section.visible === 0) continue;
      for (const mod of section.modules || []) {
        if (mod.visible === 0) continue;
        for (const item of mod.contents || []) {
          if ((item.type === 'file' || item.fileurl) && item.fileurl && !item.isexternalfile) {
            files.push({
              courseId,
              sectionName: section.name,
              moduleId: mod.id,
              moduleName: mod.name,
              modname: mod.modname,
              filename: item.filename,
              filepath: item.filepath || '/',
              fileurl: item.fileurl,
              filesize: item.filesize,
              mimetype: item.mimetype,
              timemodified: item.timemodified,
            });
          }
        }
      }
    }
    return files;
  }

  private async loadManifest(dir: string, courseId: number): Promise<DownloadManifest> {
    const manifestPath = path.join(dir, 'moodle-downloads.json');
    try {
      const raw = await fs.readFile(manifestPath, 'utf-8');
      return JSON.parse(raw) as DownloadManifest;
    } catch {
      return {
        courseId,
        updatedAt: new Date().toISOString(),
        files: {},
      };
    }
  }

  private async saveManifest(dir: string, manifest: DownloadManifest): Promise<void> {
    manifest.updatedAt = new Date().toISOString();
    const manifestPath = path.join(dir, 'moodle-downloads.json');
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  }

  private async findNonCollidingPath(dir: string, safeName: string): Promise<string> {
    const ext = path.extname(safeName);
    const stem = safeName.slice(0, safeName.length - ext.length);
    for (let i = 2; i < 1000; i++) {
      const candidate = path.join(dir, `${stem} (v${i})${ext}`);
      if (!(await fileExists(candidate))) {
        return candidate;
      }
    }
    return path.join(dir, `${stem}_${Date.now()}${ext}`);
  }

  public async downloadSingleFile(
    file: Pick<CourseFileDescriptor, 'courseId' | 'moduleId' | 'filename' | 'filepath' | 'fileurl' | 'filesize' | 'timemodified'>,
    options?: { outputDir?: string; maxBytes?: number; manifest?: DownloadManifest }
  ): Promise<FileDownloadResult> {
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
    const targetDir = options?.outputDir
      ? path.resolve(options.outputDir)
      : path.join(this.defaultDownloadDir, `curso_${file.courseId}`);

    await fs.mkdir(targetDir, { recursive: true });
    const manifest = options?.manifest ?? (await this.loadManifest(targetDir, file.courseId));
    const manifestKey = `${file.moduleId}:${file.filepath}:${file.filename}`;
    const safeName = sanitizeFilename(file.filename);
    const defaultPath = path.join(targetDir, safeName);

    try {
      this.validateSameHost(file.fileurl);

      if (file.filesize && file.filesize > maxBytes) {
        return {
          filename: file.filename,
          savedPath: defaultPath,
          status: 'failed',
          error: `Archivo excede el límite seguro (${file.filesize} bytes > ${maxBytes} bytes).`,
        };
      }

      // Verificar si ya fue descargado y no cambió en Moodle ni en disco
      const prev = manifest.files[manifestKey];
      if (prev && file.timemodified && prev.timemodified === file.timemodified) {
        const prevPath = path.join(targetDir, prev.savedFilename);
        const localHash = await computeFileSha256(prevPath);
        if (localHash && localHash === prev.sha256) {
          return {
            filename: file.filename,
            savedPath: prevPath,
            status: 'skipped_unchanged',
            sha256: localHash,
            filesize: prev.filesize,
          };
        }
      }

      const downloaded = await this.client.downloadFile(file.fileurl);
      if (downloaded.buffer.byteLength > maxBytes) {
        return {
          filename: file.filename,
          savedPath: defaultPath,
          status: 'failed',
          error: `Tamaño descargado (${downloaded.buffer.byteLength} bytes) excede el límite máximo.`,
        };
      }

      const newHash = sha256Hex(downloaded.buffer);
      let finalPath = defaultPath;
      let status: FileDownloadResult['status'] = 'downloaded';

      if (await fileExists(defaultPath)) {
        const existingHash = await computeFileSha256(defaultPath);
        if (existingHash === newHash) {
          status = 'skipped_unchanged';
        } else {
          // Nunca sobrescribir archivos locales distintos
          finalPath = await this.findNonCollidingPath(targetDir, safeName);
          await fs.writeFile(finalPath, downloaded.buffer);
          status = 'saved_new_version';
        }
      } else {
        await fs.writeFile(finalPath, downloaded.buffer);
      }

      manifest.files[manifestKey] = {
        filename: file.filename,
        savedFilename: path.basename(finalPath),
        moduleId: file.moduleId,
        filepath: file.filepath,
        sha256: newHash,
        filesize: downloaded.buffer.byteLength,
        timemodified: file.timemodified,
        downloadedAt: new Date().toISOString(),
      };

      if (!options?.manifest) {
        await this.saveManifest(targetDir, manifest);
      }

      return {
        filename: file.filename,
        savedPath: finalPath,
        status,
        sha256: newHash,
        filesize: downloaded.buffer.byteLength,
      };
    } catch (err) {
      return {
        filename: file.filename,
        savedPath: defaultPath,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async downloadCourseFiles(
    courseId: number,
    options?: { outputDir?: string; maxBytes?: number }
  ): Promise<{
    courseId: number;
    outputDir: string;
    totalFiles: number;
    downloaded: number;
    skipped: number;
    savedNewVersion: number;
    failed: number;
    results: FileDownloadResult[];
  }> {
    const targetDir = options?.outputDir
      ? path.resolve(options.outputDir)
      : path.join(this.defaultDownloadDir, `curso_${courseId}`);

    await fs.mkdir(targetDir, { recursive: true });
    const files = await this.listCourseFiles(courseId);
    const manifest = await this.loadManifest(targetDir, courseId);

    const results: FileDownloadResult[] = [];
    for (const file of files) {
      const res = await this.downloadSingleFile(file, {
        outputDir: targetDir,
        maxBytes: options?.maxBytes,
        manifest,
      });
      results.push(res);
    }

    await this.saveManifest(targetDir, manifest);

    return {
      courseId,
      outputDir: targetDir,
      totalFiles: files.length,
      downloaded: results.filter((r) => r.status === 'downloaded').length,
      skipped: results.filter((r) => r.status === 'skipped_unchanged').length,
      savedNewVersion: results.filter((r) => r.status === 'saved_new_version').length,
      failed: results.filter((r) => r.status === 'failed').length,
      results,
    };
  }
}
