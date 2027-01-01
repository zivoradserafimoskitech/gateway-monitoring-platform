// The line to a server, for tests of what happens when it is interrupted: the
// server refuses every connection, or nothing comes back any more.
import net from "node:net";

export class Line {
  private readonly to: net.NetConnectOpts;
  private server: net.Server | null = null;
  private port = 0;
  private held = false;
  private readonly sockets = new Set<net.Socket>();

  private constructor(to: net.NetConnectOpts) {
    this.to = to;
  }

  /** A line to where `url` points. */
  static async to(url: string): Promise<Line> {
    const { hostname, port } = new URL(url);
    const line = new Line({ host: hostname, port: Number(port) });
    await line.mend();
    return line;
  }

  /** The same address, over this line. */
  url(url: string): string {
    const over = new URL(url);
    over.hostname = "127.0.0.1";
    over.port = String(this.port);
    return over.toString();
  }

  /** As if the server had been stopped. */
  async cut(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise((resolve) => this.server?.close(resolve));
    this.server = null;
  }

  /** As if the network swallowed everything. */
  hang(): void {
    this.held = true;
    for (const s of this.sockets) s.pause();
  }

  async mend(): Promise<void> {
    this.held = false;
    for (const s of this.sockets) s.resume();
    if (this.server) return;
    this.server = net.createServer({ pauseOnConnect: true }, (near) => {
      const far = net.connect(this.to);
      for (const [from, to] of [[near, far], [far, near]] as const) {
        this.sockets.add(from);
        from.on("data", (data) => to.write(data));
        from.on("error", () => undefined);
        from.on("close", () => {
          this.sockets.delete(from);
          to.destroy();
        });
      }
      if (this.held) far.pause();
      else near.resume();
    });
    await new Promise<void>((resolve) => this.server!.listen(this.port, "127.0.0.1", resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async close(): Promise<void> {
    if (this.server) await this.cut();
  }
}
