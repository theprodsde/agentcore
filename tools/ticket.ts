/**
 * create_ticket backends, in precedence order: Linear -> GitHub -> simulation.
 *
 * A configured real backend that fails throws — it never falls back to a
 * simulated ticket, because a fake ticket_id during a real incident is
 * worse than an error. Simulation runs only when neither backend is
 * configured. Env and fetch are injectable so backend selection is unit
 * testable without a network.
 */

export interface CreateTicketArgs {
  title: string;
  description: string;
  severity: string;
  affected_service?: string;
}

export interface TicketResult {
  backend: "linear" | "github" | "simulation";
  ticket_id: string;
  url: string;
  title: string;
  severity: string;
  status: string;
  created_at: string;
  affected_service?: string;
  note?: string;
}

type Env = Record<string, string | undefined>;
type FetchFn = typeof fetch;

const FETCH_TIMEOUT_MS = 10_000;

export async function createTicket(
  args: CreateTicketArgs,
  env: Env = process.env,
  fetchFn: FetchFn = fetch,
): Promise<TicketResult> {
  if (env.LINEAR_API_KEY && env.LINEAR_TEAM_ID) {
    return createLinearTicket(args, env, fetchFn);
  }
  // Both vars required: GITHUB_TOKEN is auto-injected in GitHub Actions,
  // so GITHUB_REPO being unset is what prevents accidental issue creation.
  if (env.GITHUB_TOKEN && env.GITHUB_REPO) {
    return createGitHubTicket(args, env, fetchFn);
  }
  return simulateTicket(args);
}

function simulateTicket(args: CreateTicketArgs): TicketResult {
  const ticketId = `INC-${Math.floor(1000 + Math.random() * 9000)}`;
  return {
    backend: "simulation",
    ticket_id: ticketId,
    url: `https://linear.app/issues/${ticketId}`,
    title: args.title,
    severity: args.severity,
    affected_service: args.affected_service || "unknown",
    status: "open",
    created_at: new Date().toISOString(),
  };
}

async function createLinearTicket(
  args: CreateTicketArgs,
  env: Env,
  fetchFn: FetchFn,
): Promise<TicketResult> {
  const priorityMap: Record<string, number> = { critical: 1, high: 2, medium: 3, low: 4 };
  const mutation = `
    mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) { success issue { id identifier title url } }
    }`;

  const resp = await fetchFn("https://api.linear.app/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: env.LINEAR_API_KEY! },
    body: JSON.stringify({
      query: mutation,
      variables: {
        input: {
          teamId: env.LINEAR_TEAM_ID,
          title: args.title,
          description: args.description,
          priority: priorityMap[args.severity] ?? 3,
        },
      },
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!resp.ok) throw new Error(`Linear API failed: ${resp.status}`);
  const { data } = (await resp.json()) as {
    data: { issueCreate: { success: boolean; issue: { identifier: string; title: string; url: string } } };
  };

  return {
    backend: "linear",
    ticket_id: data.issueCreate.issue.identifier,
    url: data.issueCreate.issue.url,
    title: data.issueCreate.issue.title,
    severity: args.severity,
    status: "open",
    created_at: new Date().toISOString(),
  };
}

interface GitHubIssueResponse {
  number: number;
  html_url: string;
  title: string;
  state: string;
  created_at: string;
}

async function createGitHubTicket(
  args: CreateTicketArgs,
  env: Env,
  fetchFn: FetchFn,
): Promise<TicketResult> {
  const parts = env.GITHUB_REPO!.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`GITHUB_REPO must be "owner/repo", got "${env.GITHUB_REPO}"`);
  }
  const [owner, repo] = parts;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
  const label = `severity:${args.severity}`;
  const body = args.affected_service
    ? `${args.description}\n\n**Affected service:** ${args.affected_service}\n**Severity:** ${args.severity}`
    : `${args.description}\n\n**Severity:** ${args.severity}`;

  const post = (labels?: string[]) =>
    fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ title: args.title, body, ...(labels ? { labels } : {}) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

  let resp = await post([label]);
  let note: string | undefined;

  if (resp.status === 422) {
    // A missing severity label must not lose the ticket: retry without it
    // and say so in the result. Other 422s are real validation errors.
    const detail = (await resp.json().catch(() => ({}))) as {
      message?: string;
      errors?: { field?: string }[];
    };
    const labelError = detail.errors?.some((e) => e.field === "labels");
    if (!labelError) {
      throw new Error(`GitHub API failed: 422 ${detail.message ?? "Validation Failed"}`);
    }
    resp = await post();
    note = `Label "${label}" could not be applied (does it exist in ${env.GITHUB_REPO}?); issue created without it.`;
  }

  if (!resp.ok) {
    // Status + GitHub's message only — the token never enters an error.
    const detail = (await resp.json().catch(() => ({}))) as { message?: string };
    throw new Error(`GitHub API failed: ${resp.status}${detail.message ? ` ${detail.message}` : ""}`);
  }

  const issue = (await resp.json()) as GitHubIssueResponse;
  return {
    backend: "github",
    ticket_id: `#${issue.number}`,
    url: issue.html_url,
    title: issue.title,
    severity: args.severity,
    status: issue.state,
    created_at: issue.created_at,
    ...(note ? { note } : {}),
  };
}
