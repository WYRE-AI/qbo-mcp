/**
 * Entity-config → Tool[] + handler generator.
 *
 * Each EntityConfig declaratively describes the QBO operations exposed for
 * one entity. generateEntityTools emits the Tool[] (one per declared op +
 * any extras). generateEntityHandler returns a dispatch function that
 * routes a tool-call by name to either a built-in CRUD handler or a
 * caller-supplied override.
 *
 * The generator owns the boilerplate that used to be hand-written in
 * src/domains/*.ts: pagination, date-range filtering, search escaping,
 * JSON response wrapping, error wrapping. Per-entity hand-written code
 * lives in EntityExtras (e.g. invoice send, customer-list elicitation).
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { getClient } from "../utils/client.js";
import { assertQboId } from "../utils/qbo-ids.js";
import {
  buildDatedListSql,
  buildLikeSearchSql,
  type DatedListArgs,
} from "../utils/qbo-sql.js";
import type {
  EntityConfig,
  EntityExtras,
  EntityField,
  ExtraHandler,
  ToolResult,
} from "./types.js";

/** MCP tool annotations shared by generated and hand-written tools. */
export const READ_ONLY_ANNOTATIONS = { readOnlyHint: true } as const;
export const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
} as const;

/** Mark every tool in a hand-written, read-only domain with readOnlyHint. */
export function readOnlyTools(tools: Tool[]): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    annotations: { ...READ_ONLY_ANNOTATIONS },
  }));
}

function pathFor(config: EntityConfig, override?: string): string {
  return override ?? config.name.toLowerCase();
}

/**
 * Wrap an arbitrary value as the MCP tool-result shape every QBO tool
 * returns: a single text content block carrying pretty-printed JSON.
 * Exported so entity-extra handlers don't have to re-inline this shape.
 */
export function jsonText(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fieldsToSchema(fields: EntityField[]): {
  properties: Record<string, object>;
  required: string[];
} {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const f of fields) {
    const prop: Record<string, unknown> = { type: f.type, description: f.description };
    if (f.type === "array") prop.items = f.items;
    properties[f.name] = prop;
    if (f.required) required.push(f.name);
  }
  return { properties, required };
}

export function generateEntityTools(config: EntityConfig): Tool[] {
  const tools: Tool[] = [];

  if (config.list) {
    const properties: Record<string, object> = {
      startPosition: {
        type: "number",
        description: "Starting position for pagination (1-based, default: 1)",
      },
      maxResults: {
        type: "number",
        description:
          "Maximum number of results to return (default: 100, max: 1000)",
      },
    };
    if (config.list.dateRange) {
      properties.startDate = {
        type: "string",
        description: "Filter to records on or after this TxnDate (YYYY-MM-DD)",
      };
      properties.endDate = {
        type: "string",
        description: "Filter to records on or before this TxnDate (YYYY-MM-DD)",
      };
    }
    tools.push({
      name: `${config.toolPrefix}_list`,
      description: `List ${config.name} records in QuickBooks Online with pagination${config.list.dateRange ? " and optional TxnDate range" : ""}.`,
      inputSchema: { type: "object", properties },
      annotations: { ...READ_ONLY_ANNOTATIONS },
    });
  }

  if (config.get) {
    tools.push({
      name: `${config.toolPrefix}_get`,
      description: `Get a specific ${config.name} record by its ID.`,
      inputSchema: {
        type: "object",
        properties: {
          [config.get.idParam]: {
            type: "string",
            description: `The unique ${config.name} ID`,
          },
        },
        required: [config.get.idParam],
      },
      annotations: { ...READ_ONLY_ANNOTATIONS },
    });
  }

  if (config.create) {
    const { properties, required } = fieldsToSchema(config.create.fields);
    tools.push({
      name: `${config.toolPrefix}_create`,
      description: `Create a new ${config.name} record in QuickBooks Online.`,
      inputSchema: { type: "object", properties, required },
      annotations: { ...DESTRUCTIVE_ANNOTATIONS },
    });
  }

  if (config.update) {
    const { properties, required } = fieldsToSchema(config.update.fields);
    // Id + SyncToken are always required for sparse update.
    properties[config.update.idParam] = {
      type: "string",
      description: `The ${config.name} ID to update`,
    };
    properties.SyncToken = {
      type: "string",
      description:
        "Current SyncToken of the record (required by QBO for sparse updates; fetch the record first to obtain it)",
    };
    const note = config.update.note ? ` ${config.update.note}` : "";
    tools.push({
      name: `${config.toolPrefix}_update`,
      description: `Sparse-update an existing ${config.name} record. Only provided fields are changed; Id and SyncToken are required.${note}`,
      inputSchema: {
        type: "object",
        properties,
        required: [config.update.idParam, "SyncToken", ...required],
      },
      annotations: { ...DESTRUCTIVE_ANNOTATIONS },
    });
  }

  if (config.void) {
    const note = config.void.note ? ` ${config.void.note}` : "";
    tools.push({
      name: `${config.toolPrefix}_void`,
      description: `${config.void.description ?? `Void an existing ${config.name} record. The transaction stays in QuickBooks with amounts set to zero. Id and SyncToken are required (fetch the record first).`}${note}`,
      inputSchema: {
        type: "object",
        properties: {
          [config.void.idParam]: {
            type: "string",
            description: `The ${config.name} ID to void`,
          },
          SyncToken: {
            type: "string",
            description:
              "Current SyncToken of the record (required by QBO to void; fetch the record first to obtain it)",
          },
          ...config.void.extraProperties,
        },
        required: [config.void.idParam, "SyncToken"],
      },
      annotations: { ...DESTRUCTIVE_ANNOTATIONS },
    });
  }

  if (config.search) {
    tools.push({
      name: `${config.toolPrefix}_search`,
      description: `Search ${config.name} records by ${config.search.field} (LIKE match).`,
      inputSchema: {
        type: "object",
        properties: {
          term: {
            type: "string",
            description: `Search term matched against ${config.search.field} with LIKE '%term%'. '%' is a wildcard; QBO does not support an ESCAPE clause.`,
          },
          startPosition: {
            type: "number",
            description: "Starting position for pagination (1-based, default: 1)",
          },
          maxResults: {
            type: "number",
            description:
              "Maximum number of results to return (default: 100, max: 1000)",
          },
        },
        required: ["term"],
      },
      annotations: { ...READ_ONLY_ANNOTATIONS },
    });
  }

  return tools;
}

type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

/**
 * Build the lookup table of built-in handlers for one config. Each op closure
 * captures the bits it needs (path, idParam, field names) so the per-call
 * path is one map lookup + the closure body — no walking of the config tree
 * on the hot path.
 */
function builtinHandlers(config: EntityConfig): Map<string, Handler> {
  const map = new Map<string, Handler>();
  const prefix = config.toolPrefix;

  if (config.list) {
    map.set(`${prefix}_list`, async (args) => {
      const sql = buildDatedListSql(config.name, args as DatedListArgs);
      const result = await getClient().query(sql);
      return jsonText(result);
    });
  }

  if (config.get) {
    const { idParam } = config.get;
    const path = pathFor(config, config.get.pathSegment);
    map.set(`${prefix}_get`, async (args) => {
      const id = assertQboId(args[idParam], idParam, config.idPattern);
      const result = await getClient().get(`${path}/${encodeURIComponent(id)}`);
      return jsonText(result);
    });
  }

  if (config.create) {
    const path = pathFor(config, config.create.pathSegment);
    const fieldNames = config.create.fields.map((f) => f.name);
    map.set(`${prefix}_create`, async (args) => {
      const body: Record<string, unknown> = {};
      for (const k of fieldNames) {
        if (args[k] !== undefined) body[k] = args[k];
      }
      const result = await getClient().post(path, body);
      return jsonText(result);
    });
  }

  if (config.update) {
    const path = pathFor(config, config.update.pathSegment);
    const { idParam } = config.update;
    const fieldNames = config.update.fields.map((f) => f.name);
    const { prepare } = config.update;
    map.set(`${prefix}_update`, async (args) => {
      const body: Record<string, unknown> = {
        Id: assertQboId(args[idParam], idParam, config.idPattern),
        SyncToken: assertQboId(args.SyncToken, "SyncToken"),
        sparse: true,
      };
      for (const k of fieldNames) {
        if (args[k] !== undefined) body[k] = args[k];
      }
      // Resolve the client once per call: in env mode getClient() re-reads
      // QBO_CREDENTIALS_FILE, so a second call could target another company.
      const client = getClient();
      if (prepare) {
        const prepared = await prepare(args, client);
        if (prepared && "content" in prepared) return prepared;
        if (prepared) Object.assign(body, prepared.fields);
      }
      const result = await client.post(path, body);
      return jsonText(result);
    });
  }

  if (config.void) {
    const path = pathFor(config, config.void.pathSegment);
    const { idParam, style, guard } = config.void;
    const params: Record<string, string> =
      style === "include"
        ? { operation: "update", include: "void" }
        : { operation: "void" };
    map.set(`${prefix}_void`, async (args) => {
      // Validate before the guard so no request is made for a bad id.
      const body = {
        Id: assertQboId(args[idParam], idParam, config.idPattern),
        SyncToken: assertQboId(args.SyncToken, "SyncToken"),
        sparse: true,
      };
      // One client for the guard read and the void POST (see update above).
      const client = getClient();
      if (guard) {
        const refusal = await guard(args, client);
        if (refusal) return refusal;
      }
      const result = await client.post(path, body, params);
      return jsonText(result);
    });
  }

  if (config.search) {
    const { field } = config.search;
    map.set(`${prefix}_search`, async (args) => {
      const sql = buildLikeSearchSql(config.name, field, args.term as string, {
        startPosition: args.startPosition as number | undefined,
        maxResults: args.maxResults as number | undefined,
      });
      const result = await getClient().query(sql);
      return jsonText(result);
    });
  }

  return map;
}

/**
 * Return all tools (generated + extras) for one entity config.
 */
export function entityTools(config: EntityConfig, extras?: EntityExtras): Tool[] {
  return [...generateEntityTools(config), ...(extras?.tools ?? [])];
}

export type EntityDispatcher = (
  toolName: string,
  args: Record<string, unknown>
) => Promise<ToolResult | null>;

/**
 * Build a dispatcher for one entity. The handler table is constructed once
 * here and captured in the returned closure, so each tool-call is a single
 * map lookup. Returns null when the tool name doesn't belong to this entity,
 * so the registry can keep walking.
 */
export function makeEntityDispatcher(
  config: EntityConfig,
  extras?: EntityExtras
): EntityDispatcher {
  const overrides: Record<string, ExtraHandler> = extras?.handlers ?? {};
  const builtins = builtinHandlers(config);

  return async (toolName, args) => {
    const override = overrides[toolName];
    if (override) return override(args);

    const handler = builtins.get(toolName);
    if (!handler) return null;
    return handler(args);
  };
}
