import net from "node:net";
import crypto from "node:crypto";
import {
  getDefaultPipePath,
  type PipeRequest,
  type PipeResponse,
} from "@vcr/contracts";

export async function callLocalService(
  method: PipeRequest["method"],
  params?: Record<string, unknown>,
  options?: { pipePath?: string; timeoutMs?: number },
): Promise<PipeResponse> {
  const pipePath = options?.pipePath || process.env.VCR_PIPE_PATH || getDefaultPipePath();
  const timeoutMs = options?.timeoutMs ?? 5000;
  const req: PipeRequest = {
    id: crypto.randomUUID(),
    method,
    params,
  };

  return new Promise<PipeResponse>((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`Timed out connecting to VCR service at ${pipePath}`));
      }
    }, timeoutMs);

    socket.on("connect", () => {
      socket.write(JSON.stringify(req) + "\n");
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl !== -1 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buffer.slice(0, nl);
        socket.end();
        try {
          resolve(JSON.parse(line) as PipeResponse);
        } catch (err) {
          reject(err);
        }
      }
    });

    socket.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}
