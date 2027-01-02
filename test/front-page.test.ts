import { describe, it, expect } from "vitest";
import { buildServer } from "../src/rest/server.js";

describe("front page", () => {
  it("opens in a browser, without opening the API", async () => {
    const app = await buildServer();
    const page = await app.inject("/");
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("<title>NEXION");
    expect(page.body).not.toContain("99.95%");
    expect(page.body).toContain("pricing.html");
    const pricing = await app.inject("/pricing.html");
    expect(pricing.statusCode).toBe(200);
    expect(pricing.body.match(/https:\/\/buy\.stripe\.com\//g)).toHaveLength(6);
    expect((await app.inject("/health")).json().ok).toBe(true);
    await app.close();
  });
});
