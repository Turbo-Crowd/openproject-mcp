import { describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ASSISTENTE_PATRIZIA_TOOL_NAMES,
  PATRIZIA_IDENTITY,
  assertAssignedOpenWorkPackage,
  assertPatriziaIdentity,
  prohibitedFieldDrift,
  registerAssistentePatriziaTools,
} from "../scripts/assistente-patrizia-tools.js";
import type { HalResource, OpenProjectApi } from "../scripts/openproject-api.js";
import { createAssistentePatriziaServer } from "../scripts/assistente-patrizia-server.js";

const STATUS_OPEN = {
  id: 1,
  _type: "Status",
  name: "New",
  isClosed: false,
};
const STATUS_CLOSED = {
  id: 5,
  _type: "Status",
  name: "Closed",
  isClosed: true,
};

function user(overrides: Record<string, unknown> = {}): HalResource {
  return { ...PATRIZIA_IDENTITY, _type: "User", ...overrides };
}

function workPackage(
  id = 41,
  overrides: Record<string, unknown> = {},
): HalResource {
  return {
    id,
    _type: "WorkPackage",
    subject: "Synthetic work package",
    description: { format: "markdown", raw: "Synthetic" },
    startDate: "2026-01-01",
    dueDate: "2026-01-31",
    percentageDone: 20,
    lockVersion: 3,
    _links: {
      assignee: { href: "/api/v3/users/12", title: "Patrizia Gasparini" },
      status: { href: "/api/v3/statuses/1", title: "New" },
      priority: { href: "/api/v3/priorities/2", title: "Normal" },
      project: { href: "/api/v3/projects/7", title: "Synthetic" },
      type: { href: "/api/v3/types/1", title: "Task" },
    },
    ...overrides,
  };
}

function tools(server: McpServer) {
  return (server as unknown as {
    _registeredTools: Record<string, {
      inputSchema?: { _def?: { shape?: () => Record<string, unknown> } };
      handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;
    }>;
  })._registeredTools;
}

function text(response: unknown): Record<string, unknown> {
  return JSON.parse((response as { content: Array<{ text: string }> }).content[0]!.text);
}

function fakeApi(handler: (path: string, init?: RequestInit) => Promise<HalResource>): OpenProjectApi {
  return handler as OpenProjectApi;
}

async function call(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return text(await tools(server)[name]!.handler(args, {}));
}

describe("Assistente Patrizia narrow adapter inventory", () => {
  test("registers exactly the eight dedicated tools and no broad tool", () => {
    const server = createAssistentePatriziaServer(fakeApi(async () => ({})));
    const registered = tools(server);
    expect(Object.keys(registered).sort()).toEqual([...ASSISTENTE_PATRIZIA_TOOL_NAMES].sort());
    expect(registered).not.toHaveProperty("update_work_package");
    expect(registered).not.toHaveProperty("create_work_package");
  });

  test("keeps schemas strict and exposes only operation-specific fields", () => {
    const server = createAssistentePatriziaServer(fakeApi(async () => ({})));
    const registered = tools(server);
    const fields = (name: string) => Object.keys(registered[name]!.inputSchema!._def!.shape!()).sort();
    expect(fields("patrizia_add_comment")).toEqual(["comment", "confirm", "confirmation", "workPackageId"].sort());
    expect(fields("patrizia_change_status")).toEqual(["confirm", "confirmation", "statusId", "workPackageId"].sort());
    expect(fields("patrizia_change_priority")).toEqual(["confirm", "confirmation", "priorityId", "workPackageId"].sort());
    expect(fields("patrizia_get_work_package")).toEqual(["workPackageId"]);
  });
});

describe("Assistente Patrizia identity and scope guards", () => {
  test("fails closed for an identity mismatch", () => {
    expect(() => assertPatriziaIdentity(user({ id: 13 }))).toThrow("user 12");
    expect(() => assertPatriziaIdentity(user({ login: "other" }))).toThrow("user 12");
  });

  test("requires the target to remain assigned and open", async () => {
    const calls: string[] = [];
    const assigned = fakeApi(async (path) => {
      calls.push(path);
      if (path === "/api/v3/work_packages/41") return workPackage();
      return STATUS_OPEN;
    });
    const guarded = await assertAssignedOpenWorkPackage(assigned, 41);
    expect(guarded.assigneeId).toBe(12);
    expect(guarded.statusId).toBe(1);
    expect(calls).toEqual(["/api/v3/work_packages/41", "/api/v3/statuses/1"]);

    await expect(assertAssignedOpenWorkPackage(
      fakeApi(async (path) => path.includes("work_packages")
        ? workPackage(41, { _links: { ...workPackage()._links, assignee: { href: "/api/v3/users/13" } } })
        : STATUS_OPEN),
      41,
    )).rejects.toThrow("not assigned");

    await expect(assertAssignedOpenWorkPackage(
      fakeApi(async (path) => path.includes("work_packages") ? workPackage() : { ...STATUS_CLOSED, id: 1 }),
      41,
    )).rejects.toThrow("closing");
  });
});

describe("Assistente Patrizia preview and write contract", () => {
  function serverWithState(options: {
    drift?: boolean;
    identity?: HalResource;
    target?: HalResource;
  } = {}) {
    let current = options.target ?? workPackage();
    let commentWritten = false;
    const calls: Array<{ path: string; method?: string; body?: string }> = [];
    const server = createAssistentePatriziaServer(fakeApi(async (path, init) => {
      calls.push({ path, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
      if (path === "/api/v3/users/me") return options.identity ?? user();
      if (path === "/api/v3/statuses/1") return STATUS_OPEN;
      if (path === "/api/v3/statuses/2") return { id: 2, _type: "Status", name: "In progress", isClosed: false };
      if (path === "/api/v3/statuses/5") return { id: 5, _type: "Status", name: "Closed", isClosed: true };
      if (path === "/api/v3/priorities/2") return { id: 2, _type: "Priority", name: "Normal" };
      if (path === "/api/v3/priorities/3") return { id: 3, _type: "Priority", name: "High" };
      if (path.startsWith("/api/v3/work_packages/41?") && init?.method === "PATCH") {
        const payload = JSON.parse(String(init.body)) as { _links?: Record<string, { href: string }> };
        if (payload._links?.status) {
          const statusHref = payload._links.status.href;
          current = workPackage(41, { _links: { ...current._links, status: { href: statusHref } } });
        }
        if (payload._links?.priority) {
          const priorityHref = payload._links.priority.href;
          current = workPackage(41, { _links: { ...current._links, priority: { href: priorityHref } } });
        }
        return current;
      }
      if (path.startsWith("/api/v3/work_packages/41/activities?") && init?.method === "POST") {
        commentWritten = true;
        return { id: 91, version: 1, comment: { raw: "Synthetic" }, _links: { user: { href: "/api/v3/users/12" } } };
      }
      if (options.drift && commentWritten && path === "/api/v3/work_packages/41") {
        return workPackage(41, { subject: "Unexpected changed subject" });
      }
      if (path === "/api/v3/work_packages/41") return current;
      if (path.startsWith("/api/v3/work_packages/41?")) return current;
      return {};
    }));
    return { server, calls };
  }

  test("returns a preview without a mutation", async () => {
    const { server, calls } = serverWithState();
    const preview = await call(server, "patrizia_add_comment", { workPackageId: 41, comment: "Synthetic" });
    expect(preview.status).toBe("PREVIEW");
    expect(preview.fixedPolicy).toEqual({ internal: false, notify: false });
    expect(calls.some((call) => call.method === "POST" || call.method === "PATCH")).toBe(false);
  });

  test("requires the exact separate confirmation and performs one fixed-policy comment write", async () => {
    const { server, calls } = serverWithState();
    const args = { workPackageId: 41, comment: "Synthetic" };
    const preview = await call(server, "patrizia_add_comment", args);
    const confirmation = preview.confirmation as string;
    await expect(call(server, "patrizia_add_comment", { ...args, confirm: true, confirmation: "wrong" })).rejects.toThrow(/matching preview|does not match/);
    const executed = await call(server, "patrizia_add_comment", { ...args, confirm: true, confirmation });
    expect(executed.status).toBe("EXECUTED");
    const mutation = calls.find((call) => call.method === "POST");
    expect(mutation?.path).toBe("/api/v3/work_packages/41/activities?notify=false");
    expect(JSON.parse(mutation!.body!)).toEqual({
      comment: { format: "markdown", raw: "Synthetic" },
      internal: false,
    });
  });

  test("uses lockVersion and read-back for status and priority changes", async () => {
    for (const [name, operation, value] of [
      ["patrizia_change_status", "statusId", 2],
      ["patrizia_change_priority", "priorityId", 3],
    ] as const) {
      const { server, calls } = serverWithState();
      const args = { workPackageId: 41, [operation]: value };
      const preview = await call(server, name, args);
      const executed = await call(server, name, { ...args, confirm: true, confirmation: preview.confirmation });
      expect(executed.readBackVerified).toBe(true);
      const mutation = calls.find((call) => call.method === "PATCH");
      expect(JSON.parse(mutation!.body!)).toMatchObject({ lockVersion: 3 });
      expect(mutation!.path).toBe("/api/v3/work_packages/41?notify=false");
    }
  });

  test("rejects closing status and prohibited-field drift", async () => {
    const { server } = serverWithState();
    const args = { workPackageId: 41, statusId: 5 };
    await expect(call(server, "patrizia_change_status", args)).rejects.toThrow("closing");

    const driftState = serverWithState({ drift: true });
    const args2 = { workPackageId: 41, comment: "Synthetic" };
    const preview = await call(driftState.server, "patrizia_add_comment", args2);
    await expect(call(driftState.server, "patrizia_add_comment", {
      ...args2,
      confirm: true,
      confirmation: preview.confirmation,
    })).rejects.toThrow("PROHIBITED_FIELD_DRIFT");
  });
});

describe("Assistente Patrizia drift helper", () => {
  test("allows only the declared status or priority field to change", () => {
    const before = workPackage();
    const statusAfter = workPackage(41, { _links: { ...before._links, status: { href: "/api/v3/statuses/2" } } });
    expect(prohibitedFieldDrift(before, statusAfter, "status")).toEqual([]);
    const subjectAfter = workPackage(41, { subject: "Changed" });
    expect(prohibitedFieldDrift(before, subjectAfter, "status")).toContain("subject");
  });
});
