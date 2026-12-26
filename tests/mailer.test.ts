// Mail must either leave the box or fail — never be "sent" into a log file.
import { createServer, type Server } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MailNotConfiguredError, mailMode, sendMail } from "../api/lib/mailer";

const KEYS = ["EMAIL_TRANSPORT", "SMTP_URL", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"] as const;

/** The smallest SMTP server that accepts one message at a time. */
function smtpServer(received: string[]): Promise<{ server: Server; port: number }> {
  const server = createServer((sock) => {
    let body: string | null = null;
    sock.write("220 test\r\n");
    sock.on("error", () => undefined);
    sock.on("data", (d) => {
      for (const line of d.toString().split("\r\n")) {
        if (body !== null) {
          if (line === ".") {
            received.push(body);
            body = null;
            sock.write("250 stored\r\n");
          } else body += line + "\n";
        } else if (/^(EHLO|HELO|MAIL|RCPT|RSET)/i.test(line)) sock.write("250 ok\r\n");
        else if (/^DATA/i.test(line)) {
          body = "";
          sock.write("354 go on\r\n");
        } else if (/^QUIT/i.test(line)) sock.end("221 bye\r\n");
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port })),
  );
}

describe("sendMail", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
  });

  it("refuses to pretend when no mail server is configured", async () => {
    expect(mailMode()).toBe("none");
    await expect(sendMail({ to: ["a@example.com"], subject: "s", text: "t" })).rejects.toBeInstanceOf(MailNotConfiguredError);
  });

  it("logs only when that was asked for", async () => {
    process.env.EMAIL_TRANSPORT = "log";
    process.env.SMTP_HOST = "127.0.0.1";
    expect(mailMode()).toBe("log");
    expect((await sendMail({ to: ["a@example.com"], subject: "s", text: "t" })).transport).toBe("log");
  });

  it.each(["url", "separate variables"])("delivers over SMTP configured by %s", async (how) => {
    const received: string[] = [];
    const { server, port } = await smtpServer(received);
    try {
      if (how === "url") process.env.SMTP_URL = `smtp://127.0.0.1:${port}`;
      else {
        process.env.SMTP_HOST = "127.0.0.1";
        process.env.SMTP_PORT = String(port);
      }
      process.env.SMTP_FROM = "platform@example.com";
      expect(mailMode()).toBe("smtp");
      const res = await sendMail({
        to: ["ops@example.com"],
        subject: "Battery offline",
        text: "Site 1",
        attachments: [{ filename: "r.csv", content: Buffer.from("a,b\n1,2\n") }],
      });
      expect(res.transport).toBe("smtp");
      expect(received).toHaveLength(1);
      expect(received[0]).toContain("Subject: Battery offline");
      expect(received[0]).toContain("From: platform@example.com");
      expect(received[0]).toContain("filename=r.csv");
    } finally {
      server.close();
    }
  });
});
