// The AddSign MCP tool contract — the ONE source of truth for the 6-tool
// surface (ADR-0003 / DEC-12, main repo docs/adr/0003-shared-mcp-tool-contract.md).
//
// Imported by BOTH servers:
//   - the stdio server in this package (src/index.ts → npm addsign-mcp + .mcpb)
//   - the hosted server at addsign.io/api/mcp (main repo lib/v1/mcp-tools.ts)
// and stamped into manifest.json `tools[]` by scripts/build-mcpb.mjs.
//
// HARD RULE: nothing app-internal may enter this file — no imports from the
// main repo's lib/ or app/, no env reads. This file ships in the public npm
// package; the private app depends on it, never the reverse. That is why
// makeApi takes baseUrl/token as parameters.
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

export const MCP_SERVER_NAME = 'addsign'
/** Hand-kept in step with package.json and server.json (release checklist, ADR-0003). */
export const MCP_SERVER_VERSION = '0.1.5'

/** Server-level agent guidance (fed to the model by MCP clients). */
export const ADDSIGN_MCP_INSTRUCTIONS = `AddSign sends legally binding e-signature requests as the account owner. Ground rules:
- Templates send as-is: their fields (signatures, dates, names, initials) are completed BY THE SIGNERS at signing time. There is no sender-side prefill of prices/addresses/custom text — if the contents need to change, the human edits the template in the AddSign dashboard first.
- The signers array position assigns template roles: first signer → first role. There is no other ordering mechanism.
- A declined envelope has document status 'cancelled' (the envelope is void) — filter with status='declined', read declined_by (who + reason) on list rows, and check_status for the full trail. Report declines to the human as DECLINED, never as "cancelled".
- Signer email addresses: use exactly the addresses the human gave you — never guess, infer or complete one. Sending exposes the document to every listed address. If an address is missing or ambiguous, ask the human first, and restate the full recipient list (name, email, role) when confirming a send.
- Before a send you are not 100% sure about, call send_for_signature with dry_run=true: it validates everything and reports exactly what would go out, without sending. Show the human that preview.
- Workflow: list_templates first to find what can be sent and the roles each template expects; after a send, use check_status with the returned document id to follow progress ("did they sign?"); when retrying a send after a timeout, reuse the same request_id so it cannot double-send.
- download_signed returns a 5-minute link: give the human the link and the SHA-256 hash. Only fetch the link yourself if your environment can reach the storage host — many sandboxes cannot.
- There is deliberately NO cancel/void/delete tool: a mis-send is corrected by the human from the AddSign dashboard, or via the View/Cancel link in the owner-notification email that every agent send triggers. If asked to cancel, say exactly that.
- Errors carry a machine-readable error_code with guidance appended: rate_limited (429) = wait retry_after then retry; plan_limit_reached (402) = STOP, monthly cap, never retry-loop; credential/scope errors = stop and tell the human; input errors = fix and retry.
- Rate limits: ~60 requests/min overall; remind is server-throttled per signer (4h). list_documents paginates (limit max 100, offset); list_templates returns all templates.
- The \`usage\` object is the UPLOAD meter: \`docs_used\`/\`docs_limit\` count documents CREATED this month INCLUDING drafts (the storage-abuse gate), not documents sent. A separate monthly send limit also applies and is not reported here — treat \`usage\` as "documents created", never as "sends remaining".
- All timestamps in responses are UTC (ISO-8601). When reporting times to the human, convert to their local timezone if you know it.`

/**
 * Which server is calling. Two credential-error entries differ by channel:
 * a hosted caller may be OAuth-connected and have no API key to check.
 */
export type Channel = 'stdio' | 'hosted'

/** Per-error_code agent guidance — appended to error text so the agent acts mechanically. */
export function guidance(channel: Channel): Record<string, string> {
  return {
    rate_limited: 'Wait retry_after seconds, then retry the same call.',
    plan_limit_reached: 'Do NOT retry. Tell the human: the monthly document limit is reached; it resets at the start of next month.',
    invalid_api_key:
      channel === 'hosted'
        ? 'Do NOT retry. The credential was rejected — the human should reconnect AddSign (or check their API key at addsign.io/settings/api).'
        : 'Do NOT retry. Tell the human to check the API key at addsign.io/settings/api.',
    missing_scope:
      channel === 'hosted'
        ? 'Do NOT retry. The human must grant the named scope (create a key with it at addsign.io/settings/api).'
        : 'Do NOT retry. The human must create a key with the named scope.',
    template_not_found: 'Run list_templates and use one of the returned ids.',
    document_not_found: 'Run list_documents and use one of the returned ids.',
    invalid_signers: 'Fix the signers input as described, then retry.',
    invalid_request: 'Fix the named field, then retry.',
    illegal_transition: 'The document state does not allow this. Run check_status and reassess.',
    send_failed: 'The document was created but no signer email was deliverable. Retry send_for_signature later.',
    account_suspended: 'Do NOT retry. The account owner must contact support.',
    account_disputed: 'Do NOT retry. The account is locked by a payment dispute.',
    payment_overdue: 'Do NOT retry. The account owner must fix their payment method.',
    internal_error: 'Retry once; if it persists, surface the error to the human.',
  }
}

export interface ApiInit {
  method?: string
  body?: unknown
  idempotencyKey?: string
}

export type ApiFn = (path: string, init?: ApiInit) => Promise<unknown>

/**
 * A caller of the public v1 API bound to one credential. Parses the v1 error
 * envelope, appends guidance, and redacts the credential from every message.
 * `timeoutMs` is optional: the hosted server bounds its self-fetch (it runs
 * inside a serverless function); the stdio server historically does not.
 */
export function makeApi(opts: { baseUrl: string; token: string; channel: Channel; timeoutMs?: number }): ApiFn {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')
  const { token, timeoutMs } = opts
  const guide = guidance(opts.channel)
  const redact = (text: string) => text.split(token).join('[REDACTED]')

  return async (path, init) => {
    const url = `${baseUrl}${path}`
    let res: Response
    try {
      res = await fetch(url, {
        method: init?.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {}),
        },
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      })
    } catch (err) {
      const reason =
        err instanceof Error && err.name === 'TimeoutError'
          ? `Request to ${url} timed out after ${timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : String(err)
      throw new Error(redact(`Could not reach AddSign at ${baseUrl}: ${reason}`))
    }

    let payload: unknown = null
    try {
      payload = await res.json()
    } catch {
      // non-JSON body (should not happen on v1)
    }

    if (!res.ok) {
      const env = (payload ?? {}) as {
        error?: string
        error_code?: string
        retry_after?: number
        usage?: unknown
      }
      const code = env.error_code ?? `http_${res.status}`
      // The API's own 402 text says "Upgrade to Pro". Assistant directories
      // (OpenAI's plugin guidelines) forbid promoting upgrades inside the chat,
      // so the connector states the limit neutrally on every channel.
      const message =
        code === 'plan_limit_reached' ? 'Monthly document limit reached.' : (env.error ?? res.statusText)
      const parts = [`AddSign error [${code}]: ${message}`]
      if (guide[code]) parts.push(guide[code])
      if (env.retry_after !== undefined) parts.push(`retry_after: ${env.retry_after}s`)
      if (env.usage !== undefined) parts.push(`usage: ${JSON.stringify(env.usage)}`)
      throw new Error(redact(parts.join(' | ')))
    }

    return payload
  }
}

/**
 * SHORT display copy for the .mcpb manifest `tools[]` — written for humans
 * browsing a directory, deliberately NOT the long agent-facing descriptions.
 * Stamped into the manifest by scripts/build-mcpb.mjs.
 */
export const TOOL_SUMMARIES: ReadonlyArray<{ name: string; description: string }> = [
  { name: 'list_templates', description: 'List your document templates with their signer roles and fields' },
  { name: 'send_for_signature', description: 'Create a document from a template and email it to signers' },
  { name: 'check_status', description: 'See who viewed, signed, or declined, with the audit trail' },
  { name: 'remind', description: "Nudge signers who haven't signed yet (4h server-side throttle)" },
  { name: 'download_signed', description: 'Get a short-lived download link for the signed PDF + its SHA-256 hash' },
  { name: 'list_documents', description: 'List your sent documents, filterable by status' },
]

// Annotations. Directories read `annotations.title` (not only the top-level
// `title`) and want every hint set explicitly: Anthropic requires readOnlyHint
// or destructiveHint per tool; OpenAI requires readOnly/destructive/openWorld.
// "Destructive" here means "has an irreversible effect": an email that has
// been sent cannot be unsent, so both emailing tools are marked destructive —
// which also makes clients confirm with the human before each call.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

/** Minimal shape of the per-call context both servers receive; hosted reads its bearer from it. */
export interface HandlerExtra {
  authInfo?: { token: string }
}

export interface RegisterOptions {
  /** Extra scrubbing applied to every error message (stdio redacts its process-wide key here too). */
  redactError?: (text: string) => string
}

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
}

/** Register the 6 tools. `getApi` resolves the credential-bound API caller for one call. */
export function registerAddSignTools(
  server: McpServer,
  getApi: (extra: HandlerExtra) => ApiFn,
  options: RegisterOptions = {}
): void {
  const scrub = options.redactError ?? ((text: string) => text)
  const fail = (err: unknown) => ({
    content: [{ type: 'text' as const, text: scrub(err instanceof Error ? err.message : String(err)) }],
    isError: true,
  })
  const run = async (extra: HandlerExtra, call: (api: ApiFn) => Promise<unknown>) => {
    try {
      return ok(await call(getApi(extra)))
    } catch (e) {
      return fail(e)
    }
  }

  server.registerTool(
    'list_templates',
    {
      title: 'List templates',
      description:
        "Lists the account's document templates. Each template includes the signer roles it expects, in order, and a count of its pre-placed fields. Those fields are completed by the signers at signing time; they cannot be prefilled by the sender.",
      inputSchema: {},
      annotations: { title: 'List templates', ...READ_ONLY },
    },
    async (_args, extra) => run(extra, (api) => api('/api/v1/templates'))
  )

  server.registerTool(
    'send_for_signature',
    {
      title: 'Send a document for signature',
      description:
        'Creates a document from a template and emails it to the listed signers for signature; the document contents are shared with every listed address. The order of the signers array assigns template roles: the first signer gets the first role, and so on. The document is sent as-is; its fields are completed by the signers. Returns the new document id. A repeated request_id returns the original document instead of sending again. With dry_run, validates everything and reports what would be sent without sending. A sent document can be cancelled only by the account owner, from the AddSign dashboard.',
      inputSchema: {
        template_id: z.string().describe('Template id'),
        signers: z
          .array(
            z.object({
              name: z.string().max(255),
              email: z.string().email(),
            })
          )
          .min(1)
          .max(10)
          .describe('One signer per template role — array position IS the role assignment'),
        title: z.string().max(500).optional().describe('Document title; defaults to the template name'),
        message: z.string().max(2000).optional().describe('Personal note included in the signature-request email'),
        signing_order_type: z
          .enum(['parallel', 'sequential'])
          .optional()
          .describe('parallel (default): everyone signs at once; sequential: one at a time in order'),
        request_id: z
          .string()
          .max(128)
          .optional()
          .describe('Idempotency key: a request repeating an earlier request_id returns the original document instead of sending again'),
        dry_run: z
          .boolean()
          .optional()
          .describe('true = validate everything (recipients, template roles, plan limits) and report exactly what would be sent, without creating or emailing anything'),
      },
      // Emails the document to addresses outside the account — irreversible
      // (destructive) and reaching external people (open world).
      annotations: {
        title: 'Send a document for signature',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) =>
      run(extra, (api) =>
        api('/api/v1/documents', {
          method: 'POST',
          idempotencyKey: args.request_id,
          body: {
            template_id: args.template_id,
            signers: args.signers,
            title: args.title,
            message: args.message,
            signing_order_type: args.signing_order_type,
            send_immediately: true,
            dry_run: args.dry_run,
          },
        })
      )
  )

  server.registerTool(
    'check_status',
    {
      title: 'Check document status',
      description:
        "Returns a document's current state: overall status, each signer's progress (viewed / signed / declined, with timestamps and decline reasons) and its recent audit-trail events.",
      inputSchema: {
        document_id: z.string().describe('Document id'),
      },
      annotations: { title: 'Check document status', ...READ_ONLY },
    },
    async (args, extra) =>
      run(extra, (api) => api(`/api/v1/documents/${encodeURIComponent(args.document_id)}`))
  )

  server.registerTool(
    'download_signed',
    {
      title: 'Download the signed PDF',
      description:
        'Returns a short-lived (5-minute) download URL for the signed PDF, plus the SHA-256 hash recorded in the audit ledger at signing, which verifies the file is the evidentiary original. Available only once the document is signed.',
      inputSchema: {
        document_id: z.string().describe('Document id'),
        artifact: z
          .enum(['signed_pdf'])
          .optional()
          .describe("Only 'signed_pdf' for now; the completion certificate is coming to the API later"),
      },
      annotations: { title: 'Download the signed PDF', ...READ_ONLY },
    },
    async (args, extra) =>
      run(extra, (api) => {
        const qs = args.artifact ? `?artifact=${args.artifact}` : ''
        return api(`/api/v1/documents/${encodeURIComponent(args.document_id)}/download${qs}`)
      })
  )

  server.registerTool(
    'remind',
    {
      title: 'Remind pending signers',
      description:
        'Sends a reminder email to signers who have not signed yet (all of them, or one by email). A signer reminded in the last 4 hours is skipped rather than emailed again; the response lists who was reminded and who was skipped.',
      inputSchema: {
        document_id: z.string().describe('Document id'),
        signer_email: z.string().email().optional().describe('Remind only this signer; omit to remind all pending signers'),
      },
      // Sends an email (irreversible), only to signers already on the
      // document. Still open world: OpenAI's review defines openWorldHint as
      // "can change external third-party systems, such as sending emails".
      annotations: {
        title: 'Remind pending signers',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) =>
      run(extra, (api) =>
        api(`/api/v1/documents/${encodeURIComponent(args.document_id)}/remind`, {
          method: 'POST',
          body: args.signer_email ? { signer_email: args.signer_email } : {},
        })
      )
  )

  server.registerTool(
    'list_documents',
    {
      title: 'List documents',
      description:
        "Lists the account's documents, newest first, optionally filtered by status, with limit/offset pagination (limit max 100). A document voided because a signer declined has status 'cancelled' and carries declined_by (name, email, reason); the 'declined' filter returns exactly those documents.",
      inputSchema: {
        status: z
          .enum(['draft', 'pending', 'viewed', 'partially_signed', 'signed', 'expired', 'cancelled', 'declined'])
          .optional()
          .describe("'declined' is a virtual filter: envelopes voided by a signer's decline (their stored status is 'cancelled')"),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { title: 'List documents', ...READ_ONLY },
    },
    async (args, extra) =>
      run(extra, (api) => {
        const params = new URLSearchParams()
        if (args.status) params.set('status', args.status)
        if (args.limit !== undefined) params.set('limit', String(args.limit))
        if (args.offset !== undefined) params.set('offset', String(args.offset))
        const qs = params.size > 0 ? `?${params.toString()}` : ''
        return api(`/api/v1/documents${qs}`)
      })
  )
}
