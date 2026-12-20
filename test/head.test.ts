import { describe, expect, it } from "vitest";
import worker from "../src/index";

function request(path: string, method: string) {
  const req = new Request(`https://clearrecon.test${path}`, { method });
  return worker.fetch(req, {} as Env, {} as ExecutionContext);
}

describe("HEAD requests", () => {
  it.each([
    ["/", 200],
    ["/llms.txt", 200],
    ["/.well-known/mcp/server-card.json", 200],
    ["/pricing", 200],
    ["/api/health", 200],
    ["/health", 200],
    ["/missing", 404],
  ] as const)("matches GET metadata for %s without a body", async (path, status) => {
    const get = await request(path, "GET");
    const head = await request(path, "HEAD");

    expect(get.status).toBe(status);
    expect(head.status).toBe(get.status);
    expect([...head.headers]).toEqual([...get.headers]);
    expect(head.body).toBeNull();
    expect(await head.text()).toBe("");
  });

  it("advertises HEAD in CORS preflight responses", async () => {
    const response = await request("/llms.txt", "OPTIONS");
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Methods")?.split(/,\s*/)).toContain("HEAD");
  });
});
