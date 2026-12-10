import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RemoteMachineManager } from "./remote-machine-manager.js";

interface ActiveForward {
  machineId: string;
  remotePort: number;
  localPort: number;
  server: http.Server;
}

/**
 * Localhost HTTP tunnel for remote machines: opens a loopback HTTP proxy on this Mac
 * (`127.0.0.1:<localPort>`) that forwards requests over the E2EE `herdr-core` link
 * (`machine.exec`) to `http://127.0.0.1:<remotePort>` on a paired Windows/Mac/Linux host.
 *
 * Allows clicking `http://localhost:5173` inside a remote machine's terminal and viewing
 * that remote dev server right inside Peacock's embedded BrowserPane without open ports.
 */
export class RemotePortForwarder {
  private readonly forwards = new Map<string, ActiveForward>();

  constructor(private readonly machines: RemoteMachineManager) {}

  async ensureForward(machineId: string, remotePort: number): Promise<{ localUrl: string; localPort: number }> {
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error(`Invalid remote port: ${remotePort}`);
    }
    const key = `${machineId}:${remotePort}`;
    const existing = this.forwards.get(key);
    if (existing) {
      return { localUrl: `http://127.0.0.1:${existing.localPort}`, localPort: existing.localPort };
    }

    const server = http.createServer((req, res) => {
      void this.proxyHttpRequest(machineId, remotePort, req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const localPort = (server.address() as AddressInfo).port;
    this.forwards.set(key, { machineId, remotePort, localPort, server });
    return { localUrl: `http://127.0.0.1:${localPort}`, localPort };
  }

  /**
   * If `rawUrl` targets `localhost` / `127.0.0.1` and `machineId` is set, starts/reuses a
   * local loopback tunnel to that remote machine's port and returns the rewritten local URL
   * along with a human label (`machineName · localhost:5173`).
   */
  async resolveUrlForMachine(
    rawUrl: string,
    machineId?: string,
  ): Promise<{ url: string; remoteLabel?: string }> {
    if (!machineId) return { url: rawUrl };
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { url: rawUrl };
    }
    const isLocalhost =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (!isLocalhost || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      return { url: rawUrl };
    }
    const remotePort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    const { localPort } = await this.ensureForward(machineId, remotePort);
    const machine = this.machines.getMachine(machineId);
    const rewritten = new URL(parsed.toString());
    rewritten.protocol = "http:";
    rewritten.hostname = "127.0.0.1";
    rewritten.port = String(localPort);
    return {
      url: rewritten.toString(),
      remoteLabel: `${machine?.name ?? machineId} · localhost:${remotePort}`,
    };
  }

  dispose(): void {
    for (const fwd of this.forwards.values()) {
      fwd.server.close();
    }
    this.forwards.clear();
  }

  private async proxyHttpRequest(
    machineId: string,
    remotePort: number,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const bodyB64 = Buffer.concat(chunks).toString("base64");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host") continue;
        if (typeof v === "string") headers[k] = v;
        else if (Array.isArray(v)) headers[k] = v.join(", ");
      }
      const payload = JSON.stringify({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers,
        bodyB64,
        port: remotePort,
      });

      const hc = await this.machines.connect(machineId);
      const script = [
        "const http=require('http');",
        "let raw='';process.stdin.setEncoding('utf8');",
        "process.stdin.on('data',c=>raw+=c);",
        "process.stdin.on('end',()=>{",
        "const q=JSON.parse(raw);",
        "const r=http.request({hostname:'127.0.0.1',port:q.port,path:q.path,method:q.method,headers:q.headers},rs=>{",
        "const bufs=[];rs.on('data',d=>bufs.push(d));",
        "rs.on('end',()=>{process.stdout.write(JSON.stringify({status:rs.statusCode||200,headers:rs.headers,bodyB64:Buffer.concat(bufs).toString('base64')}));});",
        "});",
        "r.on('error',e=>{process.stdout.write(JSON.stringify({status:502,headers:{'content-type':'text/plain'},bodyB64:Buffer.from('Remote localhost error: '+e.message).toString('base64')}));});",
        "if(q.bodyB64)r.write(Buffer.from(q.bodyB64,'base64'));r.end();});",
      ].join("");

      const execRes = await hc.call(
        "machine.exec",
        {
          argv: ["node", "-e", script],
          input: payload,
          timeout: 15,
        },
        20_000,
      );

      if (execRes.code !== 0) {
        const stderr = Buffer.from(execRes.stderr, "base64").toString("utf8");
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Remote tunnel error: ${stderr || `exit ${execRes.code ?? "?"}`}`);
        return;
      }
      const reply = JSON.parse(Buffer.from(execRes.stdout, "base64").toString("utf8")) as {
        status: number;
        headers: Record<string, string | string[]>;
        bodyB64: string;
      };
      const outHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(reply.headers ?? {})) {
        const lower = k.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection") continue;
        outHeaders[k] = v;
      }
      const body = Buffer.from(reply.bodyB64 ?? "", "base64");
      outHeaders["content-length"] = String(body.byteLength);
      res.writeHead(reply.status ?? 200, outHeaders);
      res.end(body);
    } catch (error) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end(error instanceof Error ? error.message : String(error));
    }
  }
}
