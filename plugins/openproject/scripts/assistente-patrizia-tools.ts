import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  buildCollectionPath,
  collectionResult,
  elements,
  type HalLink,
  type HalResource,
  type OpenProjectApi,
} from "./openproject-api.js";

export const ASSISTENTE_PATRIZIA_TOOL_NAMES = [
  "patrizia_list_assigned_open_work_packages",
  "patrizia_get_work_package",
  "patrizia_list_work_package_activities",
  "patrizia_list_statuses",
  "patrizia_list_priorities",
  "patrizia_add_comment",
  "patrizia_change_status",
  "patrizia_change_priority",
] as const;

export const ASSISTENTE_PATRIZIA_WRITE_TOOL_NAMES = [
  "patrizia_add_comment",
  "patrizia_change_status",
  "patrizia_change_priority",
] as const;

export const PATRIZIA_IDENTITY = {
  id: 12,
  name: "Patrizia Gasparini",
  login: "patrizia.gasparini",
} as const;

const positiveId = z.number().int().positive();
const emptySchema = z.object({}).strict();
const paginationShape = {
  offset: positiveId.default(1).describe("One-based OpenProject result offset"),
  pageSize: z.number().int().min(1).max(100).default(25).describe("Maximum 100 results"),
};
const paginationSchema = z.object(paginationShape).strict();
const confirmationShape = {
  confirm: z.boolean().default(false).describe("Set true only with the exact confirmation returned by a prior preview"),
  confirmation: z.string().min(1).optional().describe("Exact confirmation string returned by the prior preview"),
};

export type AssistentePatriziaOperation = "comment" | "status" | "priority";

type NarrowLink = {
  href: string;
  title?: string;
};

type Identity = typeof PATRIZIA_IDENTITY;

type GuardedTarget = {
  identity: Identity;
  target: HalResource;
  status: HalResource;
  statusId: number;
  assigneeId: number;
};

type WireRequest = {
  method: "POST" | "PATCH";
  path: string;
  query: { notify: false };
  body: Record<string, unknown>;
};

type PreparedOperation = {
  operation: AssistentePatriziaOperation;
  workPackageId: number;
  guarded: GuardedTarget;
  payload: Record<string, unknown>;
  request: WireRequest;
  fingerprint: string;
  confirmation: string;
};

type PendingPreview = {
  fingerprint: string;
  createdAt: number;
};

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function link(resource: HalResource, key: string): NarrowLink | null {
  const candidate = resource._links?.[key];
  if (!candidate || Array.isArray(candidate) || typeof candidate !== "object") return null;
  const href = (candidate as HalLink).href;
  if (typeof href !== "string" || href.length === 0) return null;
  const title = (candidate as HalLink).title;
  return typeof title === "string" ? { href, title } : { href };
}

function linkId(resource: HalResource, key: string, collection: string): number | undefined {
  const href = link(resource, key)?.href;
  if (!href) return undefined;
  let pathname: string;
  try {
    pathname = new URL(href, "https://openproject.invalid").pathname;
  } catch {
    return undefined;
  }
  const match = pathname.match(new RegExp(`/api/v3/${collection}/(\\d+)$`));
  return match ? Number(match[1]) : undefined;
}

function assertWorkPackage(resource: HalResource, expectedId: number): void {
  if (resource._type !== undefined && resource._type !== "WorkPackage") {
    throw new Error(`Work package ${expectedId} resolved to an unexpected resource.`);
  }
  if (resource.id !== expectedId) {
    throw new Error(`Work package ${expectedId} returned inconsistent identity.`);
  }
}

function requireLockVersion(resource: HalResource): number {
  if (!Number.isInteger(resource.lockVersion) || (resource.lockVersion as number) < 0) {
    throw new Error("OpenProject target did not provide a valid lockVersion; refusing the operation.");
  }
  return resource.lockVersion as number;
}

function assertReference(resource: HalResource, expectedId: number, label: string): void {
  if (resource._type !== undefined && !["Status", "Priority"].includes(String(resource._type))) {
    throw new Error(`${label} ${expectedId} resolved to an unexpected resource.`);
  }
  if (resource.id !== expectedId) {
    throw new Error(`${label} ${expectedId} returned inconsistent identity.`);
  }
}

function assertOpenStatus(status: HalResource, statusId: number): void {
  assertReference(status, statusId, "Status");
  if (typeof status.isClosed !== "boolean") {
    throw new Error(`Status ${statusId} did not provide explicit isClosed metadata; refusing the operation.`);
  }
  if (status.isClosed) {
    throw new Error(`Status ${statusId} is closing and is not permitted by this adapter.`);
  }
}

export function assertPatriziaIdentity(user: HalResource): Identity {
  if (
    user.id !== PATRIZIA_IDENTITY.id ||
    user.name !== PATRIZIA_IDENTITY.name ||
    user.login !== PATRIZIA_IDENTITY.login
  ) {
    throw new Error("Authenticated OpenProject identity is not Patrizia Gasparini (user 12); refusing the operation.");
  }
  return PATRIZIA_IDENTITY;
}

async function readIdentity(api: OpenProjectApi): Promise<Identity> {
  return assertPatriziaIdentity(await api("/api/v3/users/me"));
}

export async function assertAssignedOpenWorkPackage(
  api: OpenProjectApi,
  workPackageId: number,
  identity: Identity = PATRIZIA_IDENTITY,
): Promise<GuardedTarget> {
  const target = await api(`/api/v3/work_packages/${workPackageId}`);
  assertWorkPackage(target, workPackageId);
  const assigneeId = linkId(target, "assignee", "users");
  if (assigneeId !== identity.id) {
    throw new Error(`Work package ${workPackageId} is not assigned to Patrizia Gasparini (user 12).`);
  }

  const statusId = linkId(target, "status", "statuses");
  if (!statusId) {
    throw new Error(`Work package ${workPackageId} did not provide a verifiable status link.`);
  }
  const status = await api(`/api/v3/statuses/${statusId}`);
  assertOpenStatus(status, statusId);
  return { identity, target, status, statusId, assigneeId };
}

function summaryLink(resource: HalResource, key: string, collection: string): Record<string, unknown> | null {
  const value = link(resource, key);
  if (!value) return null;
  return {
    id: linkId(resource, key, collection),
    href: value.href,
    ...(value.title ? { name: value.title } : {}),
  };
}

function referenceSummary(resource: HalResource) {
  return {
    id: resource.id,
    name: resource.name,
    position: resource.position,
    isDefault: resource.isDefault,
    isClosed: resource.isClosed,
    color: resource.color,
  };
}

export function compactPatriziaWorkPackage(
  resource: HalResource,
  status?: HalResource,
): Record<string, unknown> {
  const statusResource = status ?? {};
  return {
    id: resource.id,
    subject: resource.subject,
    description: resource.description,
    startDate: resource.startDate,
    dueDate: resource.dueDate,
    percentageDone: resource.percentageDone,
    lockVersion: resource.lockVersion,
    status: {
      id: linkId(resource, "status", "statuses"),
      name: statusResource.name ?? link(resource, "status")?.title,
      isClosed: statusResource.isClosed,
    },
    priority: summaryLink(resource, "priority", "priorities"),
    assignee: summaryLink(resource, "assignee", "users"),
    project: summaryLink(resource, "project", "projects"),
    type: summaryLink(resource, "type", "types"),
  };
}

function compactActivity(activity: HalResource): Record<string, unknown> {
  return {
    id: activity.id,
    version: activity.version,
    comment: activity.comment,
    details: activity.details,
    createdAt: activity.createdAt,
    updatedAt: activity.updatedAt,
    user: summaryLink(activity, "user", "users"),
  };
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)]),
    );
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function fieldLinkSnapshot(resource: HalResource, key: string): string | null {
  return link(resource, key)?.href ?? null;
}

const MUTABLE_FIELD_KEYS = new Set([
  "createdAt",
  "updatedAt",
  "lockVersion",
  "version",
]);

const PROHIBITED_LINK_KEYS = [
  "assignee",
  "responsible",
  "project",
  "type",
  "category",
  "version",
  "parent",
] as const;

export function snapshotMutationFields(
  resource: HalResource,
  allowedField: "status" | "priority" | null,
): Record<string, unknown> {
  const customFields = Object.fromEntries(
    Object.entries(resource)
      .filter(([key]) => /^customField/i.test(key))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  const snapshot: Record<string, unknown> = {
    subject: resource.subject,
    description: resource.description,
    startDate: resource.startDate,
    dueDate: resource.dueDate,
    percentageDone: resource.percentageDone,
    estimatedTime: resource.estimatedTime,
    remainingTime: resource.remainingTime,
    duration: resource.duration,
    customFields,
  };
  for (const key of PROHIBITED_LINK_KEYS) snapshot[`link:${key}`] = fieldLinkSnapshot(resource, key);
  if (allowedField !== "status") snapshot["link:status"] = fieldLinkSnapshot(resource, "status");
  if (allowedField !== "priority") snapshot["link:priority"] = fieldLinkSnapshot(resource, "priority");
  return snapshot;
}

export function prohibitedFieldDrift(
  before: HalResource,
  after: HalResource,
  allowedField: "status" | "priority" | null,
): string[] {
  const beforeSnapshot = snapshotMutationFields(before, allowedField);
  const afterSnapshot = snapshotMutationFields(after, allowedField);
  return Object.keys(beforeSnapshot)
    .filter((key) => stableJson(beforeSnapshot[key]) !== stableJson(afterSnapshot[key]));
}

function requestFor(
  operation: AssistentePatriziaOperation,
  workPackageId: number,
  target: HalResource,
  payload: Record<string, unknown>,
): WireRequest {
  const lockVersion = requireLockVersion(target);
  if (operation === "comment") {
    return {
      method: "POST",
      path: `/api/v3/work_packages/${workPackageId}/activities`,
      query: { notify: false },
      body: {
        comment: { format: "markdown", raw: payload.comment },
        internal: false,
      },
    };
  }
  const key = operation === "status" ? "status" : "priority";
  const collection = operation === "status" ? "statuses" : "priorities";
  const id = payload[`${key}Id`];
  return {
    method: "PATCH",
    path: `/api/v3/work_packages/${workPackageId}`,
    query: { notify: false },
    body: {
      lockVersion,
      _links: { [key]: { href: `/api/v3/${collection}/${id}` } },
    },
  };
}

function confirmationFor(request: WireRequest, operation: AssistentePatriziaOperation, workPackageId: number, target: HalResource): string {
  const fingerprint = stableJson({
    operation,
    workPackageId,
    request,
    currentStatusId: linkId(target, "status", "statuses"),
    currentPriorityId: linkId(target, "priority", "priorities"),
  });
  const digest = createHash("sha256").update(fingerprint).digest("hex");
  return `CONFIRM ${operation} ${workPackageId} ${digest}`;
}

function operationPayload(
  operation: AssistentePatriziaOperation,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (operation === "comment") return { comment: args.comment };
  if (operation === "status") return { statusId: args.statusId };
  return { priorityId: args.priorityId };
}

async function prepareOperation(
  api: OpenProjectApi,
  operation: AssistentePatriziaOperation,
  workPackageId: number,
  args: Record<string, unknown>,
): Promise<PreparedOperation> {
  const identity = await readIdentity(api);
  const guarded = await assertAssignedOpenWorkPackage(api, workPackageId, identity);
  const payload = operationPayload(operation, args);

  if (operation === "status") {
    const statusId = payload.statusId as number;
    const requestedStatus = await api(`/api/v3/statuses/${statusId}`);
    assertOpenStatus(requestedStatus, statusId);
    if (statusId === guarded.statusId) {
      throw new Error(`Work package ${workPackageId} already has status ${statusId}; refusing a no-op write.`);
    }
  }

  if (operation === "priority") {
    const priorityId = payload.priorityId as number;
    const requestedPriority = await api(`/api/v3/priorities/${priorityId}`);
    assertReference(requestedPriority, priorityId, "Priority");
    if (priorityId === linkId(guarded.target, "priority", "priorities")) {
      throw new Error(`Work package ${workPackageId} already has priority ${priorityId}; refusing a no-op write.`);
    }
  }

  const request = requestFor(operation, workPackageId, guarded.target, payload);
  const confirmation = confirmationFor(request, operation, workPackageId, guarded.target);
  return {
    operation,
    workPackageId,
    guarded,
    payload,
    request,
    fingerprint: confirmation,
    confirmation,
  };
}

function queryPath(request: WireRequest): string {
  return `${request.path}?notify=${String(request.query.notify)}`;
}

function previewValue(prepared: PreparedOperation) {
  return {
    status: "PREVIEW",
    preview: true,
    operation: prepared.operation,
    target: { workPackageId: prepared.workPackageId },
    request: {
      method: prepared.request.method,
      path: queryPath(prepared.request),
      body: prepared.request.body,
    },
    current: compactPatriziaWorkPackage(prepared.guarded.target, prepared.guarded.status),
    fixedPolicy: { internal: false, notify: false },
    confirmation: prepared.confirmation,
    message: "Review this exact target and payload, then repeat the call with confirm=true and this exact confirmation string.",
  };
}

function assertPendingConfirmation(
  pendingPreviews: Map<string, PendingPreview>,
  prepared: PreparedOperation,
  supplied: unknown,
): void {
  if (typeof supplied !== "string" || supplied.length === 0) {
    throw new Error("A separate exact confirmation string is required; refusing the write.");
  }
  const pending = pendingPreviews.get(supplied);
  if (!pending) {
    throw new Error("No matching preview exists in this adapter process; create a fresh preview before confirming.");
  }
  if (supplied !== prepared.confirmation || pending.fingerprint !== prepared.fingerprint) {
    throw new Error("Confirmation does not match the exact target, payload, or lockVersion preview; refusing the write.");
  }
  pendingPreviews.delete(supplied);
}

async function executePrepared(
  api: OpenProjectApi,
  prepared: PreparedOperation,
): Promise<Record<string, unknown>> {
  let activity: HalResource | undefined;
  if (prepared.operation === "comment") {
    activity = await api(queryPath(prepared.request), {
      method: prepared.request.method,
      body: JSON.stringify(prepared.request.body),
    });
  } else {
    await api(queryPath(prepared.request), {
      method: prepared.request.method,
      body: JSON.stringify(prepared.request.body),
    });
  }

  const after = await assertAssignedOpenWorkPackage(api, prepared.workPackageId, prepared.guarded.identity);
  const allowedField = prepared.operation === "status"
    ? "status"
    : prepared.operation === "priority"
      ? "priority"
      : null;
  const drift = prohibitedFieldDrift(prepared.guarded.target, after.target, allowedField);
  if (drift.length > 0) {
    throw new Error(`PROHIBITED_FIELD_DRIFT: ${drift.join(", ")}`);
  }

  if (prepared.operation === "status" && after.statusId !== prepared.payload.statusId) {
    throw new Error("Status read-back did not match the requested status; refusing success.");
  }
  if (prepared.operation === "priority" && linkId(after.target, "priority", "priorities") !== prepared.payload.priorityId) {
    throw new Error("Priority read-back did not match the requested priority; refusing success.");
  }

  return {
    status: "EXECUTED",
    operation: prepared.operation,
    target: compactPatriziaWorkPackage(after.target, after.status),
    ...(activity ? { activity: compactActivity(activity) } : {}),
    fixedPolicy: { internal: false, notify: false },
    readBackVerified: true,
    prohibitedFieldDrift: [],
  };
}

function rememberPreview(
  pendingPreviews: Map<string, PendingPreview>,
  confirmation: string,
  limit: number,
): void {
  pendingPreviews.set(confirmation, { fingerprint: confirmation, createdAt: Date.now() });
  while (pendingPreviews.size > limit) {
    const oldest = [...pendingPreviews.entries()].sort((left, right) => left[1].createdAt - right[1].createdAt)[0];
    if (!oldest) break;
    pendingPreviews.delete(oldest[0]);
  }
}

async function handleWrite(
  api: OpenProjectApi,
  pendingPreviews: Map<string, PendingPreview>,
  operation: AssistentePatriziaOperation,
  args: Record<string, unknown>,
): Promise<ReturnType<typeof result>> {
  const workPackageId = args.workPackageId;
  if (!Number.isInteger(workPackageId) || (workPackageId as number) <= 0) {
    throw new Error("workPackageId must be a positive integer.");
  }
  const prepared = await prepareOperation(api, operation, workPackageId as number, args);
  if (args.confirm !== true) {
    if (args.confirmation !== undefined) {
      throw new Error("Do not supply confirmation until the separate confirm=true call.");
    }
    rememberPreview(pendingPreviews, prepared.confirmation, 100);
    return result(previewValue(prepared));
  }
  assertPendingConfirmation(pendingPreviews, prepared, args.confirmation);
  return result(await executePrepared(api, prepared));
}

export function registerAssistentePatriziaTools(
  server: McpServer,
  api: OpenProjectApi,
): void {
  const pendingPreviews = new Map<string, PendingPreview>();

  server.registerTool(
    "patrizia_list_assigned_open_work_packages",
    {
      description: "List only open work packages assigned to the authenticated Patrizia Gasparini identity (OpenProject user 12).",
      inputSchema: paginationSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ offset, pageSize }) => {
      const identity = await readIdentity(api);
      const statuses = elements(await api("/api/v3/statuses"));
      const statusById = new Map<number, HalResource>();
      for (const status of statuses) {
        if (Number.isInteger(status.id)) statusById.set(status.id as number, status);
      }
      const data = await api(buildCollectionPath("/api/v3/work_packages", {
        filters: [
          { field: "assignee", operator: "=", values: [String(identity.id)] },
          { field: "status", operator: "o", values: [] },
        ],
        offset,
        pageSize,
      }));
      const visible = elements(data).map((workPackage) => {
        if (workPackage._type !== undefined && workPackage._type !== "WorkPackage") {
          throw new Error("OpenProject returned a non-work-package resource in the assigned work-package list.");
        }
        const id = workPackage.id;
        if (!Number.isInteger(id)) throw new Error("OpenProject returned a work package without a numeric ID.");
        if (linkId(workPackage, "assignee", "users") !== identity.id) {
          throw new Error(`OpenProject returned work package ${id} outside the Patrizia assignment scope.`);
        }
        const statusId = linkId(workPackage, "status", "statuses");
        if (!statusId) throw new Error(`Work package ${id} did not provide a verifiable status link.`);
        const status = statusById.get(statusId);
        if (!status) throw new Error(`Status ${statusId} was not present in the live status catalog.`);
        assertOpenStatus(status, statusId);
        return compactPatriziaWorkPackage(workPackage, status);
      });
      return result({ ...collectionResult(data), identity, elements: visible });
    },
  );

  server.registerTool(
    "patrizia_get_work_package",
    {
      description: "Read detail for one work package only after verifying that it remains open and assigned to Patrizia Gasparini (user 12).",
      inputSchema: z.object({ workPackageId: positiveId }).strict(),
      annotations: { readOnlyHint: true },
    },
    async ({ workPackageId }) => {
      const identity = await readIdentity(api);
      const guarded = await assertAssignedOpenWorkPackage(api, workPackageId, identity);
      return result({ identity, workPackage: compactPatriziaWorkPackage(guarded.target, guarded.status) });
    },
  );

  server.registerTool(
    "patrizia_list_work_package_activities",
    {
      description: "Read activity history for one work package only after verifying that it remains open and assigned to Patrizia Gasparini (user 12).",
      inputSchema: z.object({ workPackageId: positiveId, ...paginationShape }).strict(),
      annotations: { readOnlyHint: true },
    },
    async ({ workPackageId, offset, pageSize }) => {
      const identity = await readIdentity(api);
      await assertAssignedOpenWorkPackage(api, workPackageId, identity);
      const data = await api(buildCollectionPath(`/api/v3/work_packages/${workPackageId}/activities`, { offset, pageSize }));
      return result({ ...collectionResult(data), elements: elements(data).map(compactActivity) });
    },
  );

  server.registerTool(
    "patrizia_list_statuses",
    {
      description: "Read the live OpenProject status catalog, including isClosed metadata used by the non-closing status guard.",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true },
    },
    async () => result(elements(await api("/api/v3/statuses")).map(referenceSummary)),
  );

  server.registerTool(
    "patrizia_list_priorities",
    {
      description: "Read the live OpenProject priority catalog.",
      inputSchema: emptySchema,
      annotations: { readOnlyHint: true },
    },
    async () => result(elements(await api("/api/v3/priorities")).map(referenceSummary)),
  );

  server.registerTool(
    "patrizia_add_comment",
    {
      description: "Preview and, after an exact separate confirmation, add one normal non-internal non-notifying Markdown comment to one assigned open work package.",
      inputSchema: z.object({
        workPackageId: positiveId,
        comment: z.string().min(1).max(20_000).refine((value) => value.trim().length > 0, "comment must not be blank"),
        ...confirmationShape,
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => handleWrite(api, pendingPreviews, "comment", args as Record<string, unknown>),
  );

  server.registerTool(
    "patrizia_change_status",
    {
      description: "Preview and, after an exact separate confirmation, change one assigned open work package to one live non-closing status using optimistic locking.",
      inputSchema: z.object({
        workPackageId: positiveId,
        statusId: positiveId,
        ...confirmationShape,
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => handleWrite(api, pendingPreviews, "status", args as Record<string, unknown>),
  );

  server.registerTool(
    "patrizia_change_priority",
    {
      description: "Preview and, after an exact separate confirmation, change one assigned open work package to one live priority using optimistic locking.",
      inputSchema: z.object({
        workPackageId: positiveId,
        priorityId: positiveId,
        ...confirmationShape,
      }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => handleWrite(api, pendingPreviews, "priority", args as Record<string, unknown>),
  );
}
