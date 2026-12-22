/**
 * create_ticket backend selection: Linear -> GitHub -> simulation.
 * A configured-but-failing real backend must error, never silently
 * simulate a ticket during a real incident.
 */
import { describe, it, expect, vi } from "vitest";
import { createTicket } from "../../tools/ticket";

const ARGS = {
  title: "Payments latency breach",
  description: "p99 at 4.2s for 10m",
  severity: "high",
  affected_service: "payments-service",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const GITHUB_ENV = { GITHUB_TOKEN: "ghp_test_secret", GITHUB_REPO: "acme/incidents" };

describe("createTicket GitHub backend", () => {
  it("creates an issue and returns the existing ticket shape", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(201, {
        number: 42,
        html_url: "https://github.com/acme/incidents/issues/42",
        title: ARGS.title,
        state: "open",
        created_at: "2026-12-22T15:00:00Z",
      }),
    );
    const result = await createTicket(ARGS, GITHUB_ENV, fetchFn as typeof fetch);

    expect(result).toMatchObject({
      backend: "github",
      ticket_id: "#42",
      url: "https://github.com/acme/incidents/issues/42",
      title: ARGS.title,
      severity: "high",
      status: "open",
      created_at: "2026-12-22T15:00:00Z",
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/acme/incidents/issues");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer ghp_test_secret");
    const body = JSON.parse(init.body as string);
    expect(body.labels).toEqual(["severity:high"]);
    expect(body.body).toContain(ARGS.description);
    expect(body.body).toContain("payments-service");
  });

  it("retries without the label on a label-related 422 instead of losing the ticket", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(422, {
          message: "Validation Failed",
          errors: [{ resource: "Issue", code: "invalid", field: "labels" }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(201, {
          number: 7,
          html_url: "https://github.com/acme/incidents/issues/7",
          title: ARGS.title,
          state: "open",
          created_at: "2026-12-22T15:00:00Z",
        }),
      );
    const result = await createTicket(ARGS, GITHUB_ENV, fetchFn as typeof fetch);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse((fetchFn.mock.calls[1][1] as RequestInit).body as string);
    expect(retryBody.labels).toBeUndefined();
    expect(result.ticket_id).toBe("#7");
    expect(result.note).toMatch(/severity:high/);
  });

  it("errors on a configured-but-failing GitHub backend, never simulates", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(401, { message: "Bad credentials" }));
    await expect(createTicket(ARGS, GITHUB_ENV, fetchFn as typeof fetch)).rejects.toThrow(
      /GitHub API failed: 401.*Bad credentials/,
    );
  });

  it("never leaks the token into error messages", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(403, { message: "Forbidden" }));
    await expect(createTicket(ARGS, GITHUB_ENV, fetchFn as typeof fetch)).rejects.not.toThrow(
      /ghp_test_secret/,
    );
  });

  it("rejects a malformed GITHUB_REPO naming the variable", async () => {
    const fetchFn = vi.fn();
    await expect(
      createTicket(ARGS, { GITHUB_TOKEN: "t", GITHUB_REPO: "not-a-repo" }, fetchFn as typeof fetch),
    ).rejects.toThrow(/GITHUB_REPO/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("requires both GITHUB_TOKEN and GITHUB_REPO (token alone simulates)", async () => {
    const fetchFn = vi.fn();
    const result = await createTicket(ARGS, { GITHUB_TOKEN: "t" }, fetchFn as typeof fetch);
    expect(result.backend).toBe("simulation");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("createTicket precedence", () => {
  it("prefers Linear over GitHub when both are configured", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, {
        data: { issueCreate: { success: true, issue: { identifier: "INC-1", title: ARGS.title, url: "https://linear.app/issues/INC-1" } } },
      }),
    );
    const result = await createTicket(
      ARGS,
      { LINEAR_API_KEY: "lin", LINEAR_TEAM_ID: "team", ...GITHUB_ENV },
      fetchFn as typeof fetch,
    );
    expect(result.backend).toBe("linear");
    expect((fetchFn.mock.calls[0] as unknown as [string])[0]).toContain("linear.app");
  });

  it("simulates when no backend is configured", async () => {
    const result = await createTicket(ARGS, {}, vi.fn() as typeof fetch);
    expect(result.backend).toBe("simulation");
    expect(result.ticket_id).toMatch(/^INC-\d+$/);
  });
});
