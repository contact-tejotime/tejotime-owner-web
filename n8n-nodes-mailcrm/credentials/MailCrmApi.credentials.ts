import type {
  ICredentialDataDecryptedObject,
  ICredentialTestRequest,
  ICredentialType,
  IHttpRequestOptions,
  INodeProperties,
} from 'n8n-workflow';

/** Where MailCRM's API-key routes live under the TejoTime API (backend app.ts). */
const API_PATH = '/api/v1/mailcrm-api';

/** The API root for what was typed: the server's address, with or without `/api/v1/mailcrm-api`. */
function apiBase(raw: unknown): string {
  let base = String(raw ?? '').trim();
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (base.toLowerCase().endsWith(API_PATH)) base = base.slice(0, -API_PATH.length);
  return `${base}${API_PATH}`;
}

/**
 * A MailCRM API key (admin panel: MailCRM → Settings → Integrating → API keys). The key acts as the
 * owner who made it, limited to the scopes chosen for it.
 */
export class MailCrmApi implements ICredentialType {
  name = 'mailCrmApi';

  displayName = 'TejoTime MailCRM API';

  icon = 'file:mailcrm.svg' as const;

  properties: INodeProperties[] = [
    {
      displayName: 'API Address',
      name: 'baseUrl',
      type: 'string',
      default: '',
      placeholder: 'https://api.example.com',
      required: true,
      description: "The TejoTime API's address. /api/v1/mailcrm-api is added for you, so the full address works too.",
    },
    {
      displayName: 'API Key',
      name: 'apiKey',
      type: 'string',
      typeOptions: { password: true },
      default: '',
      required: true,
      description: 'Starts with mc_. Shown once when it is created; give it the scopes this workflow needs.',
    },
  ];

  /**
   * Done in code rather than with an expression: the address is cleaned up first, and n8n's
   * expressions do not accept the regular expressions that would take.
   */
  async authenticate(credentials: ICredentialDataDecryptedObject, requestOptions: IHttpRequestOptions): Promise<IHttpRequestOptions> {
    return {
      ...requestOptions,
      baseURL: apiBase(credentials.baseUrl),
      headers: { ...(requestOptions.headers ?? {}), 'X-API-Key': String(credentials.apiKey ?? '').trim() },
    };
  }

  /** GET /me answers for any valid key, whatever its scopes. */
  test: ICredentialTestRequest = {
    request: { method: 'GET', url: '/me' },
  };
}
