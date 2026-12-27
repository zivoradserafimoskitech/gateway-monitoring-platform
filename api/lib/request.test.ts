// The address a request came from is what the record and the sign-in limits go
// by: whoever could choose it would have as many tries as they like.
import { afterEach, describe, expect, it } from "vitest";
import { clientAddress, sentByOwnPage } from "./request";

const from = (forwarded: string | null, socket: string | null, hops?: string) => {
  if (hops === undefined) delete process.env.TRUSTED_PROXY_HOPS;
  else process.env.TRUSTED_PROXY_HOPS = hops;
  return clientAddress(new Request("http://app/", { headers: forwarded === null ? {} : { "x-forwarded-for": forwarded } }), socket);
};

afterEach(() => {
  delete process.env.TRUSTED_PROXY_HOPS;
  delete process.env.PUBLIC_URL;
});

describe("the address of the caller", () => {
  it("is what our proxy saw, not what the caller wrote before it", () => {
    expect(from("198.51.100.7", "10.0.0.2")).toBe("198.51.100.7");
    expect(from("1.2.3.4, 198.51.100.7", "10.0.0.2")).toBe("198.51.100.7");
  });

  it("counts as many proxies as there are", () => {
    expect(from("1.2.3.4, 198.51.100.7, 10.0.0.9", "10.0.0.2", "2")).toBe("198.51.100.7");
    expect(from("1.2.3.4", "198.51.100.7", "0")).toBe("198.51.100.7");
    expect(from("1.2.3.4, 198.51.100.7", "10.0.0.2", "many")).toBe("198.51.100.7");
  });

  it("is the socket's when nothing was forwarded", () => {
    expect(from(null, "::ffff:192.0.2.4")).toBe("192.0.2.4");
    expect(from(null, "2001:db8::1")).toBe("2001:db8::1");
    expect(from(null, null)).toBeNull();
  });
});

describe("a request from a page", () => {
  const own = (origin: string | null, host = "cloud.test") =>
    sentByOwnPage(new Request("http://app/", { headers: { host, ...(origin === null ? {} : { origin }) } }));

  it("counts when the page is ours, whatever the port, or no page at all", () => {
    expect(own("https://cloud.test")).toBe(true);
    expect(own("http://cloud.test:5173", "cloud.test:3000")).toBe(true);
    expect(own(null)).toBe(true);
    process.env.PUBLIC_URL = "https://www.volttrade.test";
    expect(own("https://www.volttrade.test")).toBe(true);
  });

  it("does not when it is another site's, or hides", () => {
    for (const other of ["https://evil.test", "https://cloud.test.evil.test", "https://notcloud.test", "null"]) expect(own(other)).toBe(false);
  });
});
