import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class StoreDiskFullError extends Error {
  readonly code = "ENOSPC";
  constructor(message = "Simulated or actual disk exhaustion while persisting blob") {
    super(message);
    this.name = "StoreDiskFullError";
  }
}

export type BlobCategory = "source" | "dependencies" | "frames" | "metadata";

export interface PutBlobResult {
  hash: string;
  size: number;
  existed: boolean;
}

/**
 * Content-addressed immutable blob store keyed by SHA-256.
 * Writes temp files, fsyncs, verifies digest, and renames atomically.
 */
export class ContentAddressedBlobStore {
  readonly objectsDir: string;
  readonly tmpDir: string;
  private simulateDiskFull = false;

  constructor(readonly rootDir: string) {
    this.objectsDir = path.join(rootDir, "objects");
    this.tmpDir = path.join(rootDir, "tmp");
    fs.mkdirSync(this.objectsDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  setSimulateDiskFull(enabled: boolean): void {
    this.simulateDiskFull = enabled;
  }

  getObjectPath(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Invalid SHA-256 object hash: ${hash}`);
    }
    return path.join(this.objectsDir, hash.slice(0, 2), hash);
  }

  has(hash: string): boolean {
    return fs.existsSync(this.getObjectPath(hash));
  }

  putBuffer(data: Buffer): PutBlobResult {
    if (this.simulateDiskFull) {
      throw new StoreDiskFullError("Disk full (ENOSPC): cannot write object blob");
    }

    const hash = crypto.createHash("sha256").update(data).digest("hex");
    const targetPath = this.getObjectPath(hash);
    if (fs.existsSync(targetPath)) {
      return { hash, size: data.length, existed: true };
    }

    const prefixDir = path.dirname(targetPath);
    fs.mkdirSync(prefixDir, { recursive: true });

    const tempFile = path.join(this.tmpDir, `${crypto.randomUUID()}.tmp`);
    let fd: number | null = null;
    try {
      fd = fs.openSync(tempFile, "w");
      fs.writeSync(fd, data, 0, data.length, 0);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      // Verify digest before atomic publish
      const readBack = fs.readFileSync(tempFile);
      const verifyHash = crypto.createHash("sha256").update(readBack).digest("hex");
      if (verifyHash !== hash) {
        throw new Error(`Blob digest mismatch after write: expected ${hash}, got ${verifyHash}`);
      }

      if (!fs.existsSync(targetPath)) {
        fs.renameSync(tempFile, targetPath);
      } else {
        fs.unlinkSync(tempFile);
      }
      return { hash, size: data.length, existed: false };
    } catch (err: any) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
      } catch {
        // ignore
      }
      if (err?.code === "ENOSPC") {
        throw new StoreDiskFullError(err.message);
      }
      throw err;
    }
  }

  putFile(filePath: string): PutBlobResult {
    const buf = fs.readFileSync(filePath);
    return this.putBuffer(buf);
  }

  putJson(value: unknown): PutBlobResult {
    return this.putBuffer(Buffer.from(JSON.stringify(value), "utf8"));
  }

  getBuffer(hash: string): Buffer {
    const targetPath = this.getObjectPath(hash);
    const buf = fs.readFileSync(targetPath);
    const actual = crypto.createHash("sha256").update(buf).digest("hex");
    if (actual !== hash) {
      throw new Error(`Corrupt CAS blob ${hash}: actual digest ${actual}`);
    }
    return buf;
  }

  getJson<T = unknown>(hash: string): T {
    return JSON.parse(this.getBuffer(hash).toString("utf8")) as T;
  }

  deleteBlob(hash: string): boolean {
    const targetPath = this.getObjectPath(hash);
    if (!fs.existsSync(targetPath)) return false;
    fs.unlinkSync(targetPath);
    return true;
  }

  listAllHashes(): string[] {
    const result: string[] = [];
    if (!fs.existsSync(this.objectsDir)) return result;
    for (const prefix of fs.readdirSync(this.objectsDir, { withFileTypes: true })) {
      if (!prefix.isDirectory()) continue;
      const subDir = path.join(this.objectsDir, prefix.name);
      for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (entry.isFile() && /^[a-f0-9]{64}$/.test(entry.name)) {
          result.push(entry.name);
        }
      }
    }
    return result;
  }

  /**
   * Reconciles incomplete temp files left behind after a crash.
   */
  reconcileTmpFiles(): number {
    if (!fs.existsSync(this.tmpDir)) return 0;
    let removed = 0;
    for (const entry of fs.readdirSync(this.tmpDir, { withFileTypes: true })) {
      if (entry.isFile()) {
        fs.unlinkSync(path.join(this.tmpDir, entry.name));
        removed += 1;
      }
    }
    return removed;
  }
}
