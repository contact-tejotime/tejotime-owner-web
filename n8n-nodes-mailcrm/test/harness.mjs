// A stand-in for the parts of n8n the node uses, so it can run without an n8n install: parameters
// (with the description's own defaults, as n8n fills them), resource locators, authenticated HTTP
// with errors wrapped the way n8n wraps them, and binary data.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { NodeApiError } = require('n8n-workflow');
const { MailCrm, RESOURCES } = require('../dist/nodes/MailCrm/MailCrm.node.js');
const { MailCrmApi } = require('../dist/credentials/MailCrmApi.credentials.js');

export const node = new MailCrm();
export const credential = new MailCrmApi();
export { RESOURCES };

const NODE = { id: 'test', name: 'MailCRM', type: 'mailCrm', typeVersion: 1, position: [0, 0], parameters: {} };

/** Whether a property is shown for these parameter values (n8n's displayOptions.show). */
function shown(prop, values) {
  const show = prop.displayOptions?.show ?? {};
  return Object.entries(show).every(([k, allowed]) => allowed.includes(values[k]));
}

/** The values n8n would hold for this node: the shown properties' defaults, then what was set. */
export function parametersFor(set) {
  const values = { ...set };
  // Twice, so a field shown by another field's default (e.g. Limit by Return All) is filled too.
  for (let pass = 0; pass < 2; pass++) {
    for (const p of node.description.properties) {
      if (p.name in values || !shown(p, values)) continue;
      values[p.name] = structuredClone(p.default);
    }
  }
  return values;
}

function read(values, name, fallback, options) {
  let v = name in values ? values[name] : fallback;
  if (v === undefined) throw new Error(`Could not get parameter "${name}"`);
  if (options?.extractValue && v && typeof v === 'object' && '__rl' in v) v = v.value;
  if (options?.extractValue && v && typeof v === 'object' && 'mode' in v && 'value' in v) v = v.value;
  return v;
}

export function makeHttp({ baseUrl, apiKey }) {
  const creds = { baseUrl, apiKey };
  const calls = [];
  async function httpRequestWithAuthentication(type, options) {
    if (type !== 'mailCrmApi') throw new Error(`unexpected credential type ${type}`);
    const o = await credential.authenticate(creds, { ...options });
    const url = new URL(o.baseURL + o.url);
    for (const [k, v] of Object.entries(o.qs ?? {})) url.searchParams.set(k, String(v));
    const headers = { ...(o.headers ?? {}) };
    let body;
    if (o.body !== undefined) {
      if (Buffer.isBuffer(o.body) || typeof o.body === 'string') body = o.body;
      else {
        body = JSON.stringify(o.body);
        headers['content-type'] ??= 'application/json';
      }
    }
    const res = await fetch(url, { method: o.method ?? 'GET', headers, body });
    calls.push(`${o.method ?? 'GET'} ${url.pathname}${url.search}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const type_ = res.headers.get('content-type') ?? '';
    let data;
    if (o.encoding === 'arraybuffer') data = buf;
    else if (type_.includes('application/json')) data = buf.length ? JSON.parse(buf.toString('utf8')) : undefined;
    else data = buf.length ? buf.toString('utf8') : undefined;
    if (!res.ok) {
      // As n8n does: the HTTP error (body on `response`) wrapped in a NodeApiError.
      const httpError = Object.assign(new Error(`Request failed with status code ${res.status}`), {
        response: { status: res.status, data, headers: Object.fromEntries(res.headers) },
      });
      throw new NodeApiError(NODE, httpError);
    }
    if (o.returnFullResponse) return { body: data, headers: Object.fromEntries(res.headers), statusCode: res.status };
    return data;
  }
  return { httpRequestWithAuthentication, calls };
}

function contextFor(http, values, items) {
  return {
    getInputData: () => items,
    getNodeParameter: (name, _i, fallback, options) => read(values, name, fallback, options),
    getCurrentNodeParameter: (name, options) => {
      try {
        return read(values, name, undefined, options);
      } catch {
        return undefined;
      }
    },
    getNode: () => NODE,
    continueOnFail: () => false,
    helpers: {
      httpRequestWithAuthentication: http.httpRequestWithAuthentication,
      prepareBinaryData: async (data, fileName, mimeType) => ({ data: data.toString('base64'), fileName, mimeType, fileSize: String(data.length) }),
      assertBinaryData: (i, field) => {
        const b = items[i]?.binary?.[field];
        if (!b) throw new Error(`The item has no binary field "${field}"`);
        return b;
      },
      getBinaryDataBuffer: async (i, field) => Buffer.from(items[i].binary[field].data, 'base64'),
    },
  };
}

/** Run one operation the way n8n would, for one input item; answers the output items. */
export async function run(http, set, items = [{ json: {} }]) {
  const values = parametersFor(set);
  const ctx = contextFor(http, values, items);
  const [out] = await node.execute.call(ctx);
  return out;
}

/** A searchable list or a dropdown, as the editor fills it. */
export async function pick(http, kind, method, set = {}, filter) {
  const values = parametersFor(set);
  const ctx = contextFor(http, values, []);
  const fn = node.methods[kind][method];
  if (!fn) throw new Error(`no ${kind} method ${method}`);
  return fn.call(ctx, filter);
}

/** A CSV as an n8n binary item. */
export function csvItem(text, fileName = 'leads.csv') {
  return { json: {}, binary: { data: { data: Buffer.from(text, 'utf8').toString('base64'), fileName, mimeType: 'text/csv' } } };
}
