#!/usr/bin/env node
// addsign-mcp — stateless stdio MCP server over the AddSign public v1 API.
//
// Design (docs/addsign-mcp-spec.md §4): this server holds no AddSign secrets
// beyond the USER's own API key from the environment, speaks only the public
// v1 API, and never touches a database. Compromise of an install compromises
// exactly one user's key, revocable at addsign.io/settings/api.
//
// The key comes from ADDSIGN_API_KEY (env only — never in prompts or tool
// output) and is redacted from every error this server surfaces.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const API_KEY = process.env.ADDSIGN_API_KEY ?? ''
const BASE_URL = (process.env.ADDSIGN_BASE_URL ?? 'https://addsign.io').replace(/\/+$/, '')

if (!API_KEY) {
  console.error(
    'ADDSIGN_API_KEY is not set. Create a key at https://addsign.io/settings/api and set it in the environment before starting addsign-mcp.'
  )
  process.exit(1)
}

// Per-error_code agent guidance (spec §6) — appended to error text so the
// calling agent acts mechanically instead of guessing.
const GUIDANCE: Record<string, string> = {
  rate_limited: 'Wait retry_after seconds, then retry the same call.',
  plan_limit_reached: 'Do NOT retry. Tell the human: monthly document limit reached — upgrade or wait for the monthly reset.',
  invalid_api_key: 'Do NOT retry. Tell the human to check the API key at addsign.io/settings/api.',
  missing_scope: 'Do NOT retry. The human must create a key with the named scope.',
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

function redact(text: string): string {
  return text.split(API_KEY).join('[REDACTED]')
}

interface ApiInit {
  method?: string
  body?: unknown
  idempotencyKey?: string
}

async function api(path: string, init?: ApiInit): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {}),
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    })
  } catch (err) {
    throw new Error(
      redact(`Could not reach AddSign at ${BASE_URL}: ${err instanceof Error ? err.message : String(err)}`)
    )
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
    const parts = [`AddSign error [${code}]: ${env.error ?? res.statusText}`]
    if (GUIDANCE[code]) parts.push(GUIDANCE[code])
    if (env.retry_after !== undefined) parts.push(`retry_after: ${env.retry_after}s`)
    if (env.usage !== undefined) parts.push(`usage: ${JSON.stringify(env.usage)}`)
    throw new Error(redact(parts.join(' | ')))
  }

  return payload
}

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
}

function fail(err: unknown) {
  return {
    content: [{ type: 'text' as const, text: redact(err instanceof Error ? err.message : String(err)) }],
    isError: true,
  }
}

const INSTRUCTIONS = `AddSign sends legally binding e-signature requests as the account owner. Ground rules:
- Templates send as-is: their fields (signatures, dates, names, initials) are completed BY THE SIGNERS at signing time. There is no sender-side prefill of prices/addresses/custom text — if the contents need to change, the human edits the template in the AddSign dashboard first.
- The signers array position assigns template roles: first signer → first role. There is no other ordering mechanism.
- A declined envelope has document status 'cancelled' (the envelope is void) — filter with status='declined', read declined_by (who + reason) on list rows, and check_status for the full trail. Report declines to the human as DECLINED, never as "cancelled".
- Before a send you are not 100% sure about, call send_for_signature with dry_run=true: it validates everything and reports exactly what would go out, without sending.
- There is deliberately NO cancel/void/delete tool: a mis-send is corrected by the human from the AddSign dashboard, or via the View/Cancel link in the owner-notification email that every agent send triggers. If asked to cancel, say exactly that.
- Errors carry a machine-readable error_code with guidance appended: rate_limited (429) = wait retry_after then retry; plan_limit_reached (402) = STOP, monthly cap, never retry-loop; credential/scope errors = stop and tell the human; input errors = fix and retry.
- Rate limits: ~60 requests/min overall; remind is server-throttled per signer (4h). list_documents paginates (limit max 100, offset); list_templates returns all templates.`

const server = new McpServer({ name: 'addsign', version: '0.1.4' }, { instructions: INSTRUCTIONS })

server.registerTool(
  'list_templates',
  {
    title: 'List templates',
    description:
      "List the sender's document templates. Each template carries the signer roles it expects (fill exactly these, in order, when calling send_for_signature) and a summary of its pre-placed fields — those fields are completed by the SIGNERS at signing time; they cannot be prefilled by the sender. Start here to find what can be sent.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      return ok(await api('/api/v1/templates'))
    } catch (e) {
      return fail(e)
    }
  }
)

server.registerTool(
  'send_for_signature',
  {
    title: 'Send a document for signature',
    description:
      'Create a document from a template and email it to signers for signature. IMPORTANT: sending exposes the document contents to every listed email — NEVER guess or infer a signer email address. Use exactly the emails the human gave you; if any is missing or ambiguous, ask the human before calling this tool, and restate the recipient list in your confirmation. ARRAY POSITION assigns template roles: the first signer gets the first role, and so on. The document sends as-is — its fields are filled by the signers at signing, not by you. Returns the document id — poll check_status with it. Pass a stable request_id when you might retry: a replayed request returns the original document instead of double-sending. A mis-sent envelope can be voided by the human from the AddSign dashboard (Cancel).',
    inputSchema: {
      template_id: z.string().describe('Template id from list_templates'),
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
        .describe('Idempotency key — reuse the same value when retrying after a timeout'),
      dry_run: z
        .boolean()
        .optional()
        .describe('true = validate everything (recipients, template roles, plan limits) and report exactly what WOULD be sent — without creating or emailing anything. Use it to show the human the outcome before the real send.'),
    },
    // Side-effectful (emails real people) but not destructive; scoped to the
    // account's own templates/contacts, no open-world access.
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  async (args) => {
    try {
      return ok(
        await api('/api/v1/documents', {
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
    } catch (e) {
      return fail(e)
    }
  }
)

server.registerTool(
  'check_status',
  {
    title: 'Check document status',
    description:
      'Get the current state of a document: overall status, each signer (viewed / signed / declined, with timestamps and decline reasons), and the recent audit-trail events. This is the polling surface — call it when the human asks "did they sign?".',
    inputSchema: {
      document_id: z.string().describe('Document id from send_for_signature or list_documents'),
    },
    annotations: { readOnlyHint: true },
  },
  async (args) => {
    try {
      return ok(await api(`/api/v1/documents/${encodeURIComponent(args.document_id)}`))
    } catch (e) {
      return fail(e)
    }
  }
)

server.registerTool(
  'download_signed',
  {
    title: 'Download the signed PDF',
    description:
      'Get a short-lived (5 min) download URL for the signed PDF, plus the SHA-256 hash the audit ledger recorded at signing. Give the human the URL to download; the hash lets them (or any tool) verify the file is the evidentiary original. Only fetch the URL yourself if your environment permits network access to addsign.io — many sandboxes do not. Only works once the document status is signed.',
    inputSchema: {
      document_id: z.string().describe('Document id'),
      artifact: z
        .enum(['signed_pdf'])
        .optional()
        .describe("Only 'signed_pdf' for now; the completion certificate is coming to the API later"),
    },
    annotations: { readOnlyHint: true },
  },
  async (args) => {
    try {
      const qs = args.artifact ? `?artifact=${args.artifact}` : ''
      return ok(await api(`/api/v1/documents/${encodeURIComponent(args.document_id)}/download${qs}`))
    } catch (e) {
      return fail(e)
    }
  }
)

server.registerTool(
  'remind',
  {
    title: 'Remind pending signers',
    description:
      'Send a reminder email to signers who have not signed yet (all of them, or one by email). Server-side throttling applies: a signer reminded in the last 4 hours is skipped, not re-emailed — the response lists who was reminded and who was skipped.',
    inputSchema: {
      document_id: z.string().describe('Document id'),
      signer_email: z.string().email().optional().describe('Remind only this signer; omit to remind all pending signers'),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  async (args) => {
    try {
      return ok(
        await api(`/api/v1/documents/${encodeURIComponent(args.document_id)}/remind`, {
          method: 'POST',
          body: args.signer_email ? { signer_email: args.signer_email } : {},
        })
      )
    } catch (e) {
      return fail(e)
    }
  }
)

server.registerTool(
  'list_documents',
  {
    title: 'List documents',
    description:
      "List the sender's documents, newest first, optionally filtered by status. Each row carries declined_by (name, email, reason) when a signer declined — such envelopes have status 'cancelled', but ALWAYS report them to the human as declined, with the reason. Paginate with limit/offset (limit max 100).",
    inputSchema: {
      status: z
        .enum(['draft', 'pending', 'viewed', 'partially_signed', 'signed', 'expired', 'cancelled', 'declined'])
        .optional()
        .describe("'declined' is a virtual filter: envelopes voided by a signer's decline (their stored status is 'cancelled')"),
      limit: z.number().int().min(1).max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    annotations: { readOnlyHint: true },
  },
  async (args) => {
    try {
      const params = new URLSearchParams()
      if (args.status) params.set('status', args.status)
      if (args.limit !== undefined) params.set('limit', String(args.limit))
      if (args.offset !== undefined) params.set('offset', String(args.offset))
      const qs = params.size > 0 ? `?${params.toString()}` : ''
      return ok(await api(`/api/v1/documents${qs}`))
    } catch (e) {
      return fail(e)
    }
  }
)

const transport = new StdioServerTransport()
await server.connect(transport)
console.error(`addsign-mcp ready (${BASE_URL})`)
