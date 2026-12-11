import { NodeOperationError } from 'n8n-workflow';
import type {
  IDataObject,
  IExecuteFunctions,
  IHttpRequestMethods,
  INodeExecutionData,
  INodeProperties,
  INodePropertyOptions,
} from 'n8n-workflow';
import { apiRequest, apiRequestAllPages, type BinaryAnswer } from './transport';

/**
 * Every operation of the node is one row: its HTTP call, the fields it shows, how its request is
 * built and how its answer becomes n8n items. MailCrm.node.ts turns the rows into the node's
 * description (resource → operation → fields) and runs them.
 */

/** How an answer becomes items. */
export type Output =
  /** One item: the object answered, or `{success: true}` when the API answers nothing. */
  | 'item'
  /** One item per row of an array, or of `items` in an object. No rows, no items. */
  | 'list'
  /** Pages of `{items, total}` (page / pageSize), with Return All and Limit fields. */
  | 'pages'
  /** Pages by `limit` / `offset` (arrays, or `{items}`), with Return All and Limit fields. */
  | 'offset'
  /** A file: binary data on the item, the file's name and type in its JSON. */
  | 'binary';

export interface RequestParts {
  qs?: IDataObject;
  body?: unknown;
  /** With a body: sent as it is with this content type (a CSV upload). */
  contentType?: string;
}

export interface Operation {
  value: string;
  name: string;
  /** For n8n's actions list, e.g. "Get a campaign". */
  action: string;
  description: string;
  method: IHttpRequestMethods;
  /** `{param}` is filled from the field of that name (a resource locator or a string), URL-encoded. */
  path: string;
  fields?: INodeProperties[];
  request?: (ctx: IExecuteFunctions, i: number) => RequestParts | Promise<RequestParts>;
  output?: Output;
  /** For `pages` and `offset`: the most the API answers per page. */
  pageSize?: number;
  /** For `binary`: the file name when the API gives none. */
  fileName?: string;
}

export interface Resource {
  value: string;
  name: string;
  operations: Operation[];
}

// ---- Field builders ----

type Extra = Partial<INodeProperties>;

export const str = (name: string, displayName: string, extra: Extra = {}): INodeProperties => ({ displayName, name, type: 'string', default: '', ...extra });

export const text = (name: string, displayName: string, extra: Extra = {}): INodeProperties =>
  str(name, displayName, { typeOptions: { rows: 6 }, ...extra });

export const num = (name: string, displayName: string, def: number, extra: Extra = {}): INodeProperties => ({ displayName, name, type: 'number', default: def, ...extra });

export const bool = (name: string, displayName: string, def: boolean, extra: Extra = {}): INodeProperties => ({ displayName, name, type: 'boolean', default: def, ...extra });

export const json = (name: string, displayName: string, def: string, extra: Extra = {}): INodeProperties => ({ displayName, name, type: 'json', default: def, ...extra });

export const choice = (name: string, displayName: string, options: Array<[string, string] | [string, string, string]>, def: string, extra: Extra = {}): INodeProperties => ({
  displayName,
  name,
  type: 'options',
  default: def,
  options: options.map(([value, label, description]) => ({ name: label, value, ...(description ? { description } : {}) })),
  ...extra,
});

export const multi = (name: string, displayName: string, options: Array<[string, string]>, extra: Extra = {}): INodeProperties => ({
  displayName,
  name,
  type: 'multiOptions',
  default: [],
  options: options.map(([value, label]) => ({ name: label, value })),
  ...extra,
});

/** Options loaded from the API by a `methods.loadOptions` function. */
export const loaded = (name: string, displayName: string, method: string, extra: Extra = {}): INodeProperties => ({
  displayName,
  name,
  type: 'options',
  default: '',
  typeOptions: { loadOptionsMethod: method },
  ...extra,
});

export const loadedMulti = (name: string, displayName: string, method: string, extra: Extra = {}): INodeProperties => ({
  displayName,
  name,
  type: 'multiOptions',
  default: [],
  typeOptions: { loadOptionsMethod: method },
  ...extra,
});

export const coll = (name: string, displayName: string, options: INodeProperties[], extra: Extra = {}): INodeProperties => ({
  displayName,
  name,
  type: 'collection',
  placeholder: 'Add Field',
  default: {},
  options,
  ...extra,
});

const UUID = '^\\s*[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\s*$';

/**
 * A resource locator: pick from a searchable list (a `methods.listSearch` function) or paste an ID.
 * `dependsOn` names the fields the list is filtered by, so it reloads when they change.
 */
export function locator(
  name: string,
  displayName: string,
  searchListMethod: string,
  { required = true, dependsOn = [], description }: { required?: boolean; dependsOn?: string[]; description?: string } = {},
): INodeProperties {
  return {
    displayName,
    name,
    type: 'resourceLocator',
    default: { mode: 'list', value: '' },
    required,
    ...(description ? { description } : {}),
    modes: [
      {
        displayName: 'From List',
        name: 'list',
        type: 'list',
        typeOptions: { searchListMethod, searchable: true },
      },
      {
        displayName: 'By ID',
        name: 'id',
        type: 'string',
        placeholder: 'e.g. 3f9c2a1e-…',
        validation: [{ type: 'regex', properties: { regex: UUID, errorMessage: 'An ID looks like 3f9c2a1e-5b7d-4c1a-9e2f-8a6b4c3d2e1f' } }],
      },
    ],
    ...(dependsOn.length ? { typeOptions: { loadOptionsDependsOn: dependsOn.map((d) => `${d}.value`) } } : {}),
  };
}

// ---- Shared option lists ----

export const ENROLLMENT: Array<[string, string]> = [
  ['active', 'Active'],
  ['contacted', 'Contacted'],
  ['completed', 'Completed'],
  ['bounced', 'Bounced'],
  ['unsubscribed', 'Unsubscribed'],
  ['wrong_person', 'Wrong Person'],
];

export const INTERESTS: Array<[string, string]> = [
  ['interested', 'Interested'],
  ['not_interested', 'Not Interested'],
  ['out_of_office', 'Out of Office'],
  ['auto_reply', 'Auto Reply'],
];

export const WEEKDAYS: Array<[string, string]> = [
  ['0', 'Monday'],
  ['1', 'Tuesday'],
  ['2', 'Wednesday'],
  ['3', 'Thursday'],
  ['4', 'Friday'],
  ['5', 'Saturday'],
  ['6', 'Sunday'],
];

// ---- Reading fields ----

export function param<T = unknown>(ctx: IExecuteFunctions, i: number, name: string, fallback?: T): T {
  return ctx.getNodeParameter(name, i, fallback as never) as T;
}

/** A resource locator's (or a plain field's) value, trimmed. */
export function idOf(ctx: IExecuteFunctions, i: number, name: string): string {
  const v = ctx.getNodeParameter(name, i, '', { extractValue: true }) as unknown;
  return v === undefined || v === null ? '' : String(v).trim();
}

/** A JSON field: an object or array as typed (or as an expression gave it). */
export function parseJson(ctx: IExecuteFunctions, i: number, value: unknown, label: string): unknown {
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (s === '') return undefined;
  try {
    return JSON.parse(s);
  } catch {
    throw new NodeOperationError(ctx.getNode(), `${label} is not valid JSON`, { itemIndex: i });
  }
}

/** IDs from a multi-select, an expression's array, or text separated by commas, spaces or new lines. */
export function idList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  return [...new Set(parts.map((v) => String(v).trim()).filter(Boolean))];
}

/** The collection's fields with the empty ones left out (an optional field left blank means "unchanged"). */
export function filled(values: IDataObject): IDataObject {
  const out: IDataObject = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

/** A date or date-time field as YYYY-MM-DD. */
export function day(ctx: IExecuteFunctions, i: number, value: unknown, label: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? '').trim());
  if (!m) throw new NodeOperationError(ctx.getNode(), `${label}: use a date like 2026-01-31`, { itemIndex: i });
  return m[1]!;
}

// ---- Description ----

/** The `operation` dropdown and the fields of every resource, each field shown only where it belongs. */
export function describe(resources: Resource[]): INodeProperties[] {
  const props: INodeProperties[] = [
    {
      displayName: 'Resource',
      name: 'resource',
      type: 'options',
      noDataExpression: true,
      default: 'campaign',
      options: resources.map((r) => ({ name: r.name, value: r.value })).sort((a, b) => a.name.localeCompare(b.name)),
    },
  ];
  for (const r of resources) {
    const ops: INodePropertyOptions[] = r.operations
      .map((o) => ({ name: o.name, value: o.value, action: o.action, description: o.description }))
      .sort((a, b) => a.name.localeCompare(b.name));
    props.push({
      displayName: 'Operation',
      name: 'operation',
      type: 'options',
      noDataExpression: true,
      displayOptions: { show: { resource: [r.value] } },
      default: r.operations[0]!.value,
      options: ops,
    });
  }
  // A field used by several operations appears once, shown for all of them.
  const merged = new Map<string, INodeProperties>();
  const order: string[] = [];
  for (const r of resources) {
    for (const o of r.operations) {
      for (const f of fieldsOf(o)) {
        const key = `${r.value}\u0000${f.name}\u0000${JSON.stringify(f)}`;
        const seen = merged.get(key);
        if (seen) {
          (seen.displayOptions!.show!.operation as string[]).push(o.value);
          continue;
        }
        const show = { ...(f.displayOptions?.show ?? {}), resource: [r.value], operation: [o.value] };
        merged.set(key, { ...f, displayOptions: { ...(f.displayOptions ?? {}), show } });
        order.push(key);
      }
    }
  }
  return [...props, ...order.map((k) => merged.get(k)!)];
}

/** An operation's own fields, plus Return All / Limit for paged lists and the file field for downloads. */
function fieldsOf(o: Operation): INodeProperties[] {
  const own = o.fields ?? [];
  if (o.output === 'pages' || o.output === 'offset') {
    return [
      ...own,
      bool('returnAll', 'Return All', false, { description: 'Whether to return all results or only up to a given limit' }),
      num('limit', 'Limit', 50, {
        typeOptions: { minValue: 1 },
        description: 'Max number of results to return',
        displayOptions: { show: { returnAll: [false] } },
      }),
    ];
  }
  if (o.output === 'binary') {
    return [
      ...own,
      str('binaryPropertyName', 'Put Output File in Field', {
        default: 'data',
        required: true,
        hint: 'The name of the output binary field to put the file in',
      }),
    ];
  }
  return own;
}

// ---- Running ----

/** The path with each `{field}` replaced by that field's value. */
function pathFor(ctx: IExecuteFunctions, i: number, o: Operation): string {
  return o.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const v = idOf(ctx, i, name);
    if (!v) {
      const label = (o.fields ?? []).find((f) => f.name === name)?.displayName ?? name;
      throw new NodeOperationError(ctx.getNode(), `${label} is required`, { itemIndex: i });
    }
    return encodeURIComponent(v);
  });
}

function asItems(answer: unknown, i: number, unwrap: boolean): INodeExecutionData[] {
  const paired = { item: i };
  if (answer === undefined || answer === null || answer === '') return [{ json: { success: true }, pairedItem: paired }];
  const rows = Array.isArray(answer)
    ? answer
    : unwrap && typeof answer === 'object' && Array.isArray((answer as { items?: unknown }).items)
      ? (answer as { items: unknown[] }).items
      : null;
  if (rows) {
    if (rows.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r))) {
      return (rows as IDataObject[]).map((json) => ({ json, pairedItem: paired }));
    }
    return [{ json: { values: rows as IDataObject[] }, pairedItem: paired }];
  }
  if (typeof answer === 'object') return [{ json: answer as IDataObject, pairedItem: paired }];
  return [{ json: { result: answer as string }, pairedItem: paired }];
}

async function offsetPages(ctx: IExecuteFunctions, i: number, o: Operation, path: string, parts: RequestParts): Promise<IDataObject[]> {
  const returnAll = param<boolean>(ctx, i, 'returnAll', false);
  const limit = returnAll ? Infinity : Math.max(1, param<number>(ctx, i, 'limit', 50));
  const size = Math.min(o.pageSize ?? 200, limit);
  const out: IDataObject[] = [];
  for (let offset = 0; ; offset += size) {
    const answer = (await apiRequest(ctx, o.method, path, { ...parts, qs: { ...parts.qs, limit: size, offset } })) as unknown;
    const rows = (Array.isArray(answer) ? answer : ((answer as { items?: IDataObject[] })?.items ?? [])) as IDataObject[];
    out.push(...rows);
    if (out.length >= limit) return out.slice(0, limit);
    if (rows.length < size) return out;
  }
}

export async function runOperation(ctx: IExecuteFunctions, i: number, o: Operation): Promise<INodeExecutionData[]> {
  const path = pathFor(ctx, i, o);
  const parts = o.request ? await o.request(ctx, i) : {};
  const paired = { item: i };
  switch (o.output ?? 'item') {
    case 'pages': {
      const returnAll = param<boolean>(ctx, i, 'returnAll', false);
      const limit = returnAll ? 0 : Math.max(1, param<number>(ctx, i, 'limit', 50));
      const rows = await apiRequestAllPages(ctx, path, parts.qs ?? {}, { returnAll, limit, pageSize: o.pageSize ?? 200 });
      return rows.map((json) => ({ json, pairedItem: paired }));
    }
    case 'offset': {
      const rows = await offsetPages(ctx, i, o, path, parts);
      return rows.map((json) => ({ json, pairedItem: paired }));
    }
    case 'binary': {
      const file = (await apiRequest(ctx, o.method, path, { ...parts, binary: true })) as BinaryAnswer;
      const field = param<string>(ctx, i, 'binaryPropertyName', 'data') || 'data';
      const fileName = file.fileName ?? o.fileName ?? 'download';
      const binary = await ctx.helpers.prepareBinaryData(file.data, fileName, file.mimeType);
      return [{ json: { fileName, mimeType: file.mimeType, size: file.data.length }, binary: { [field]: binary }, pairedItem: paired }];
    }
    case 'list':
      return asItems(await apiRequest(ctx, o.method, path, parts), i, true);
    default:
      return asItems(await apiRequest(ctx, o.method, path, parts), i, false);
  }
}
