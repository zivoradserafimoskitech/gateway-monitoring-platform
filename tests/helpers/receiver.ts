// Something on the other end: takes what is posted to it, and answers as told.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export class Receiver {
  readonly got: Received[] = [];
  /** How to answer; 200 unless a test says otherwise. */
  answer: (r: Received) => Reply | Promise<Reply> = () => ({});
  private constructor(private readonly server: http.Server) {}

  static async listen(): Promise<Receiver> {
    const server = http.createServer();
    const self = new Receiver(server);
    server.on("request", (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (p: Buffer) => parts.push(p));
      req.on("end", async () => {
        const text = Buffer.concat(parts).toString("utf8");
        const received = { path: req.url ?? "", headers: req.headers, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
        self.got.push(received);
        const { status = 200, headers = {}, body = { ok: true } } = await self.answer(received);
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return self;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** What came to a path that starts like this. */
  at(path: string): Received[] {
    return this.got.filter((r) => r.path.startsWith(path));
  }

  reset(): void {
    this.got.length = 0;
    this.answer = () => ({});
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
