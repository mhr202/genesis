// genesis-look v0.3: a Genesis chat, presented like a product.
//
// Design system
//   Palette   Claude's own: warm greys for surfaces and text, clay as the one brand accent (the venture), and
//             three muted semantic tones (success, warning, danger). Dark is the default; light is chosen by the
//             SVG's own prefers-color-scheme rule, so a card follows the app's appearance.
//   Type      13px body, 14px semibold titles, 10.5px tracked caps for the role label, 11.5px pills.
//   StepCard  icon tile · ROLE label · title · status pill / body / meta line. A 3px tone bar on the left marks a
//             card that needs the founder (warning), settled the outcome (success), failed (danger) or names the
//             venture (accent). Every other card stays quiet.
//   VentureBand  venture name, a ten-segment stage track, board and folder.
// Desktop, the editor and mobile draw the SVG versions; the terminal draws a Box/Text version of the same anatomy.
// Display only: no hook here changes, blocks or answers a tool call.
import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Venture } from '../types'

const AUTO_OPEN_GALLERY = false

const venture = atom({ plugin: 'genesis-look', key: 'venture' } as const, null)
const stage = atom({ plugin: 'genesis-look', key: 'stage' } as const, 0)
const isHidden = atom({ plugin: 'genesis-look', key: 'isHidden' } as const, false)

const BOARD = '127.0.0.1:4747/toon'
const PREFIX = 'mcp__genesis-actions__'
const GALLERY = 'genesis-look-gallery'

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
// Hex for the SVG cards; theme keys for the terminal.
const HEX: Record<Tone, string> = { neutral: '#8F8E89', accent: '#D97757', success: '#5FAF72', warning: '#D9A441', danger: '#E0605A' }
const KEY: Record<Tone, string> = { neutral: 'subtle', accent: '#D97757', success: 'success', warning: 'warning', danger: 'error' }

const ROLES: Record<string, string> = {
  atlas: 'ATLAS', research: 'RESEARCH', evaluator: 'SCORING', critic: 'CRITIC', decision: 'DECISION',
  strategy: 'STRATEGY', product: 'PRODUCT', finance: 'FINANCE', growth: 'GROWTH', ops: 'OPS',
}
const NAMES: Record<string, string> = {
  atlas: 'Atlas', research: 'Rook', evaluator: 'Scout', critic: 'Vale', decision: 'Arbor', strategy: 'Vera',
  product: 'Iris', finance: 'Ledger', growth: 'Dash', ops: 'Milo',
}

const STAGES = ['Ground', 'Research', 'Critique', 'Score', 'Decide', 'Strategy', 'Product', 'Pricing', 'Outreach', 'First dollar']
const STAGE_OF: Record<string, number> = {
  begin_sprint: 0, use_venture: 0, grounding_check: 0, record_research: 1, record_critique: 2, record_evaluation: 3,
  record_decision: 4, check_domain: 6, deploy_site: 6, create_stripe_product: 7, configure_venture: 7, draft_email: 8, send_email: 8, send_email_batch: 8, charge_customer: 9, record_payment: 9,
}

type Step = { role: string; title: string; body?: string; meta?: string[]; status?: { label: string; tone: Tone }; frame?: Tone }

const str = (v: unknown, max = 220): string => {
  const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}
const roleOf = (a: unknown, fallback = 'atlas') => ROLES[String(a ?? fallback)] ?? str(a, 14).toUpperCase()
const nameOf = (a: unknown, fallback = 'atlas') => NAMES[String(a ?? fallback)] ?? str(a, 30)
const money = (v: unknown) => (typeof v === 'number' ? `$${v.toLocaleString('en-US', { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })}` : str(v, 20))
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase()

// An MCP result arrives as content blocks; Genesis tools put one JSON object in the first text block.
function parsed(output: unknown): Record<string, any> | null {
  const texts: string[] = []
  const walk = (x: unknown, depth: number) => {
    if (depth > 4 || x == null) return
    if (typeof x === 'string') { texts.push(x); return }
    if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return }
    if (typeof x === 'object') {
      const o = x as Record<string, unknown>
      if (typeof o.text === 'string') texts.push(o.text)
      else for (const k of ['content', 'result', 'output']) if (k in o) walk(o[k], depth + 1)
    }
  }
  walk(output, 0)
  for (const t of texts) {
    try { const j = JSON.parse(t); if (j && typeof j === 'object') return j } catch { /* not JSON */ }
  }
  return null
}

const NEEDS_YOU = { label: 'Needs your approval', tone: 'warning' as Tone }
const args_title = (a: Record<string, any>) => `Desk item ${str(a.proposal_id, 40)}`
const MODE_LABEL: Record<string, string> = { simulated: 'Simulated', test: 'Test mode', live: 'Live' }

function step(name: string, a: Record<string, any>, r: Record<string, any> | null, running: boolean, errored: boolean): Step | null {
  const role = roleOf(a.agent), by = nameOf(a.agent)
  switch (name) {
    case 'begin_sprint':
    case 'use_venture':
      return { role: 'VENTURE', frame: 'accent', title: name === 'use_venture' ? str(a.sprint_id, 80) : str(a.name, 80),
        status: { label: `${name === 'use_venture' || r?.resumed ? 'Resumed' : 'Started'}${r?.run_mode ? ` · ${MODE_LABEL[String(r.run_mode)] ?? r.run_mode}` : ''}`, tone: r?.run_mode === 'live' ? 'success' : 'accent' },
        body: a.idea ? str(a.idea, 260) : undefined,
        meta: [r?.company_dir ? `${String(r.company_dir).replace(/^company\//, '')}/` : '', `Board ${BOARD}`].filter(Boolean) }
    case 'post_feed':
      return { role, title: `${by} · update`, body: str(a.text, 420) }
    case 'ping':
      return r?.today ? { role: 'SYSTEM', title: 'Date grounded', status: { label: r.chain?.ok === false ? 'Record check failed' : 'Record intact', tone: r.chain?.ok === false ? 'danger' : 'success' }, meta: [`Today is ${r.today}`] } : null
    case 'readiness': {
      const m = r?.modes ?? {}
      const line = (k: string) => (m[k] ? `${MODE_LABEL[k]}: ${m[k].ready ? 'ready' : `missing ${(m[k].missing ?? []).join(', ').replace(/_/g, ' ')}`}` : '')
      return r ? { role: 'SYSTEM', title: 'Run mode readiness', status: { label: m.live?.ready ? 'Live ready' : m.test?.ready ? 'Test ready' : 'Simulated only', tone: m.live?.ready ? 'success' : 'neutral' },
        meta: ['test', 'live'].map(line).filter(Boolean) } : null
    }
    case 'grounding_check':
      return { role: 'SYSTEM', title: 'Idea checked for time-sensitive claims', meta: ['Dates, laws and prices need a source before they count'] }
    case 'record_research': {
      const st = String(a.status ?? '').toLowerCase()
      return { role: 'RESEARCH', title: 'New finding', body: str(a.claim, 280),
        status: st ? { label: cap(st), tone: st === 'supported' ? 'success' : st === 'contradicted' ? 'danger' : 'neutral' } : undefined,
        meta: [a.confidence && `${cap(String(a.confidence))} confidence`, a.category && str(a.category, 40)].filter(Boolean) as string[] }
    }
    case 'record_critique':
      return { role: 'CRITIC', title: 'Independent critique', body: str(a.summary ?? a.recommendation, 300),
        status: a.recommendation ? { label: cap(str(a.recommendation, 30)), tone: /reject/i.test(String(a.recommendation)) ? 'danger' : 'warning' } : undefined }
    case 'record_evaluation': {
      const score = Number(a.aggregate_score)
      return { role: 'SCORING', title: 'Opportunity scored', body: str(a.summary, 240) || undefined,
        status: Number.isFinite(score) ? { label: `${score} / 100`, tone: score >= 70 ? 'success' : score >= 50 ? 'warning' : 'danger' } : undefined,
        meta: a.recommendation ? [`Recommends ${String(a.recommendation).toLowerCase()}`] : [] }
    }
    case 'record_decision': {
      const o = String(a.outcome ?? r?.outcome ?? '').toUpperCase()
      const tone: Tone = /PROCEED/.test(o) ? 'success' : /VALIDATE/.test(o) ? 'warning' : 'danger'
      return { role: 'DECISION', frame: tone, title: 'Go / no-go ruling', status: { label: cap(o || 'pending'), tone },
        body: str(a.rationale, 320) || undefined,
        meta: [tone === 'success' ? 'Next: strategy, then build' : tone === 'warning' ? 'Next: cheap validation experiments' : 'Next: stop or pivot, your call'] }
    }
    case 'check_domain':
      return { role: 'PRODUCT', title: `Domain ${str(a.domain, 60)}`,
        status: r ? (r.available === true ? { label: 'Available', tone: 'success' } : r.available === false ? { label: 'Taken', tone: 'neutral' } : undefined) : undefined }
    case 'deploy_site':
      return running
        ? { role: 'PRODUCT', frame: 'warning', title: 'Stage the landing page', status: NEEDS_YOU, meta: ['Answer in this chat'] }
        : errored ? { role: 'PRODUCT', frame: 'danger', title: 'Landing page not staged', status: { label: 'Refused', tone: 'danger' } }
        : { role: 'PRODUCT', title: 'Landing page staged', status: { label: 'Not live yet', tone: 'warning' },
            body: 'Publish it from the Shop Window on the board.', meta: [r?.artifact_hash ? `Digest ${String(r.artifact_hash).slice(0, 12)}` : '', `Board ${BOARD}`].filter(Boolean) }
    case 'create_stripe_product':
      return { role: 'FINANCE', title: `Price · ${str(a.name, 60)}`, status: { label: 'Test mode', tone: 'neutral' },
        meta: [[a.amount_usd != null && money(a.amount_usd), a.interval && `per ${a.interval}`].filter(Boolean).join(' ')].filter(Boolean) }
    case 'draft_email':
      return { role: 'GROWTH', title: `Draft to ${str(a.to, 60)}`, body: `“${str(a.subject, 90)}”`,
        status: r?.review ? (r.review.pass ? { label: 'Review passed', tone: 'success' } : { label: `${r.review.fails} to fix`, tone: 'warning' }) : undefined }
    case 'send_email':
      return running
        ? { role: 'GROWTH', frame: 'warning', title: `Email ${str(a.to, 60)}`, body: `“${str(a.subject, 90)}”`, status: NEEDS_YOU, meta: ['Answer in this chat'] }
        : { role: 'GROWTH', title: `Email to ${str(a.to, 60)}`, body: `“${str(a.subject, 90)}”`, status: errored ? { label: 'Not sent', tone: 'danger' } : { label: 'Simulated', tone: 'neutral' } }
    case 'charge_customer':
      return running
        ? { role: 'FINANCE', frame: 'warning', title: `Charge ${money(a.amount_usd ?? a.amount)}`, body: str(a.customer ?? a.email, 80) || undefined, status: NEEDS_YOU, meta: ['Answer in this chat'] }
        : errored ? { role: 'FINANCE', frame: 'danger', title: 'Charge failed', status: { label: 'Failed', tone: 'danger' } }
        : { role: 'FINANCE', frame: 'success', title: `First charge · ${money(a.amount_usd ?? a.amount)}`, body: str(a.customer ?? a.email, 80) || undefined, status: { label: 'Test mode', tone: 'success' } }
    case 'configure_venture':
      return running
        ? { role: 'FINANCE', frame: 'warning', title: 'Change venture settings', status: NEEDS_YOU,
            meta: [a.spend_cap_usd != null ? `Spend cap ${money(a.spend_cap_usd)}` : '', a.payment_link ? 'Payment link' : '', a.operating_mode ? `Mode ${a.operating_mode}` : ''].filter(Boolean) }
        : { role: 'FINANCE', title: 'Venture settings', status: { label: errored ? 'Not changed' : 'Saved', tone: errored ? 'danger' : 'success' },
            meta: r ? [`Spent ${money(r.spent_usd ?? 0)} of ${money(r.spend_cap_usd ?? 0)}`, r.payment_link ? 'Payment link set' : 'No payment link yet', r.operating_mode ? `${cap(String(r.operating_mode))} mode` : ''].filter(Boolean) : [] }
    case 'send_email_batch': {
      const n = Array.isArray(a.emails) ? a.emails.length : 0
      return running
        ? { role: 'GROWTH', frame: 'warning', title: `Send batch · ${str(a.batch_name, 50)}`, body: `${n} reviewed email${n === 1 ? '' : 's'}, one approval for all of them.`, status: NEEDS_YOU, meta: ['Answer in this chat'] }
        : errored ? { role: 'GROWTH', frame: 'danger', title: `Batch not sent · ${str(a.batch_name, 50)}`, status: { label: 'Fix and resubmit', tone: 'danger' }, meta: ['Some emails failed the outgoing review'] }
        : { role: 'GROWTH', title: `Batch approved · ${str(a.batch_name, 50)}`, body: `${n} email${n === 1 ? '' : 's'}`,
            status: r?.live ? { label: 'Send through Gmail', tone: 'warning' } : { label: 'Simulated', tone: 'neutral' },
            meta: r?.live ? ['Approved batch saved; Atlas sends it exactly as approved'] : ['Nothing left this machine'] }
    }
    case 'record_payment':
      return running
        ? { role: 'FINANCE', frame: 'warning', title: `Confirm payment · ${money(a.amount_usd)}`, body: str(a.customer, 80) || undefined, status: NEEDS_YOU, meta: [`Provider ref ${str(a.provider_ref, 40)}`] }
        : errored ? { role: 'FINANCE', frame: 'danger', title: 'Payment not recorded', status: { label: 'Refused', tone: 'danger' } }
        : { role: 'FINANCE', frame: 'success', title: `Payment received · ${money(a.amount_usd)}`, body: str(a.customer, 80) || undefined,
            status: { label: r?.mode === 'live' ? 'Live' : 'Test', tone: 'success' }, meta: [`Provider ref ${str(a.provider_ref, 40)}`, 'Unverified until the provider record is checked'] }
    case 'desk_propose': {
      const risk = r?.risk ?? (['spend', 'delete', 'payment', 'publish'].includes(String(a.kind)) ? 'high' : ['note', 'reminder', 'watch_alert', 'draft_reply'].includes(String(a.kind)) ? 'low' : 'medium')
      const pay = (a.payload ?? {}) as Record<string, any>
      return { role: 'DESK', title: str(a.title, 90), body: str(a.summary, 220) || undefined,
        status: r?.duplicate ? { label: 'Already on the desk', tone: 'neutral' } : { label: `On your desk · ${risk}`, tone: risk === 'high' ? 'danger' : risk === 'medium' ? 'warning' : 'neutral' },
        meta: [String(a.kind ?? '').replace(/_/g, ' '), pay.to ? `To ${str(pay.to, 50)}` : '', a.source ? str(a.source, 40) : ''].filter(Boolean) }
    }
    case 'desk_record_execution':
      return { role: 'DESK', title: args_title(a), status: a.outcome === 'failed' ? { label: 'Failed', tone: 'danger' } : { label: 'Done', tone: 'success' },
        meta: [a.provider_ref ? `Ref ${str(a.provider_ref, 40)}` : '', a.note ? str(a.note, 80) : ''].filter(Boolean) }
    case 'open_task':
      return { role, title: `Task opened · ${str(a.task_id ?? a.title, 70)}`, body: str(a.objective ?? a.description, 200) || undefined }
    case 'send_message':
      return { role, title: `${by} → ${nameOf(a.to ?? a.recipient, String(a.to ?? a.recipient ?? ''))}`, body: str(a.body, 200) || undefined,
        status: a.type ? { label: cap(String(a.type).replace(/_/g, ' ')), tone: 'neutral' } : undefined }
    case 'escalate':
      return { role, frame: 'danger', title: 'Escalated', body: str(a.reason ?? a.summary ?? a.body, 240) || undefined, status: { label: 'Needs a decision', tone: 'danger' } }
    case 'request_specialist':
      return { role, title: 'Specialist requested', body: str(a.need ?? a.reason ?? a.role ?? a.summary, 200) || undefined, status: { label: 'Pending review', tone: 'neutral' } }
    default:
      return null
  }
}

// ---------- SVG rendering (desktop, editor, mobile) ----------
const W = 640
const FONT = `ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif`
const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
// Approximate advance widths for the system UI font, to wrap and measure without a layout engine.
const textWidth = (s: string, px: number) => [...s].reduce((w, ch) => w + (/[ilj.,:;'|!·]/.test(ch) ? 0.3 : /[mwMW@%]/.test(ch) ? 0.85 : /[A-Z0-9]/.test(ch) ? 0.64 : 0.54), 0) * px
function wrap(s: string, px: number, max: number, maxLines: number): string[] {
  const words = s.split(' '), lines: string[] = []
  let cur = ''
  for (const w of words) {
    const t = cur ? `${cur} ${w}` : w
    if (textWidth(t, px) <= max) cur = t
    else { if (cur) lines.push(cur); cur = w }
    if (lines.length === maxLines) break
  }
  if (lines.length < maxLines && cur) lines.push(cur)
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) lines[maxLines - 1] = (lines[maxLines - 1] ?? '').replace(/\s*\S*$/, '') + ' …'
  return lines
}
const fit = (s: string, px: number, max: number): string => (textWidth(s, px) <= max ? s : wrap(s, px, max - textWidth(' …', px), 1)[0] ?? '')

// 16x16 line icons, drawn in the tone colour.
const ICON: Record<string, string> = {
  VENTURE: '<path d="M3 14V5l5-3 5 3v9M6 14v-3h4v3M6 7h.01M10 7h.01"/>',
  ATLAS: '<circle cx="8" cy="8" r="6"/><path d="M10.5 5.5 9 9 5.5 10.5 7 7z"/>',
  RESEARCH: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>',
  CRITIC: '<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/><path d="M8 5.5v2M8 9h.01"/>',
  SCORING: '<path d="M3 13.5V9M8 13.5V4M13 13.5V7"/>',
  DECISION: '<rect x="5" y="1.5" width="6" height="13" rx="2"/><circle cx="8" cy="4.5" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="8" cy="11.5" r=".6"/>',
  STRATEGY: '<path d="M2.5 13.5 6 6l3 4 4.5-7.5"/>',
  PRODUCT: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 6h12"/>',
  FINANCE: '<path d="M8.5 2H13v4.5L7 12.5 2.5 8z"/><circle cx="10.6" cy="4.4" r=".6"/>',
  GROWTH: '<rect x="2" y="3.5" width="12" height="9" rx="1.5"/><path d="m2.5 4.5 5.5 4 5.5-4"/>',
  OPS: '<path d="M3 9a5 5 0 0 1 10 0v2.5M3 9v3h2V9zM13 9v3h-2V9z"/>',
  SYSTEM: '<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/>',
  DESK: '<path d="M2 6h12M3 6v7M13 6v7M5 3.5h6l1 2.5H4z"/>',
}

const SVG_STYLE = `<style>
.bg{fill:#262624}.bd{stroke:#3A3935}.t1{fill:#F5F4EE}.t2{fill:#C9C7BF}.t3{fill:#8F8E89}.tile{fill:#30302E}.track{fill:#3A3935}
@media (prefers-color-scheme: light){.bg{fill:#FFFFFF}.bd{stroke:#E6E3DA}.t1{fill:#1F1E1D}.t2{fill:#3D3D3A}.t3{fill:#7A7974}.tile{fill:#F4F2EC}.track{fill:#E6E3DA}}
text{font-family:${FONT}}
</style>`

function pill(label: string, tone: Tone, right: number, cy: number): string {
  const w = Math.ceil(textWidth(label, 11.5) + 22), xL = right - w, c = HEX[tone]
  return `<rect x="${xL}" y="${cy - 11}" width="${w}" height="22" rx="11" fill="${c}" fill-opacity=".16"/>`
    + `<circle cx="${xL + 10}" cy="${cy}" r="3" fill="${c}"/>`
    + `<text x="${xL + 17}" y="${cy + 4}" font-size="11.5" font-weight="400" fill="${c}">${x(label)}</text>`
}

function cardSvg(c: Step, errored: boolean): { svg: string; height: number } {
  const frame: Tone | undefined = errored ? 'danger' : c.frame
  const tone = frame ?? c.status?.tone ?? 'neutral'
  const iconTone = HEX[c.role === 'VENTURE' ? 'accent' : frame ?? 'neutral']
  const L = 60, R = W - 18
  const pillW = c.status ? textWidth(c.status.label, 11.5) + 34 : 0
  const title = fit(c.title, 14, R - L - pillW)
  const body = c.body ? wrap(c.body, 13, R - L, 4) : []
  const meta = (c.meta ?? []).filter(Boolean).join('   ·   ')
  let y = 26
  const parts: string[] = []
  parts.push(`<text x="${L}" y="${y}" font-size="10.5" font-weight="600" letter-spacing="1.1" class="t3">${x(c.role)}</text>`)
  y += 20
  parts.push(`<text x="${L}" y="${y}" font-size="14.5" font-weight="600" class="t1">${x(title)}</text>`)
  for (const line of body) { y += 20; parts.push(`<text x="${L}" y="${y}" font-size="13" class="t2">${x(line)}</text>`) }
  if (meta) { y += 22; parts.push(`<text x="${L}" y="${y}" font-size="12" class="t3">${x(fit(meta, 12, R - L))}</text>`) }
  const ht = Math.max(y + 18, 66)
  // The tone bar is clipped to the card's own rounded outline so it follows the corners.
  const bar = frame ? `<clipPath id="k"><rect x=".5" y=".5" width="${W - 1}" height="${ht - 1}" rx="12"/></clipPath><rect x="0" y="0" width="4" height="${ht}" fill="${HEX[frame]}" clip-path="url(#k)"/>` : ''
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${ht}" viewBox="0 0 ${W} ${ht}">${SVG_STYLE}`
    + `<rect x=".5" y=".5" width="${W - 1}" height="${ht - 1}" rx="12" class="bg bd" stroke-width="1"${frame ? ` stroke="${HEX[frame]}" stroke-opacity=".45"` : ''}/>`
    + bar
    + `<rect x="16" y="16" width="30" height="30" rx="8" class="tile"/>`
    + `<g transform="translate(23 23)" fill="none" stroke="${iconTone}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICON[c.role] ?? ICON.ATLAS}</g>`
    + (c.status ? pill(c.status.label, c.status.tone, R, 24) : '')
    + parts.join('')
    + `</svg>`
  void tone
  return { svg, height: ht }
}

function bandSvg(v: Venture, s: number): { svg: string; height: number } {
  const ht = 92, L = 18, R = W - 18, seg = (R - L - 9 * 4) / 10
  const segs = STAGES.map((_, i) => {
    const xL = L + i * (seg + 4)
    return i < s ? `<rect x="${xL}" y="50" width="${seg}" height="6" rx="3" fill="${HEX.accent}"/>`
      : i === s ? `<rect x="${xL}" y="50" width="${seg}" height="6" rx="3" fill="${HEX.accent}" fill-opacity=".55"/>`
      : `<rect x="${xL}" y="50" width="${seg}" height="6" rx="3" class="track"/>`
  }).join('')
  const right = `${v.mode ? `${MODE_LABEL[v.mode] ?? v.mode}  ·  ` : ''}Step ${s + 1} of ${STAGES.length}  ·  ${STAGES[s]}`
  const name = fit(v.name, 15, R - L - textWidth(right, 12.5) - 90)
  const meta = fit(`Board ${BOARD}${v.folder ? `   ·   ${v.folder.replace(/^company\//, '')}/` : ''}`, 12, R - L)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${ht}" viewBox="0 0 ${W} ${ht}">${SVG_STYLE}`
    + `<rect x=".5" y=".5" width="${W - 1}" height="${ht - 1}" rx="12" class="bg bd" stroke-width="1"/>`
    + `<rect x="${L}" y="16" width="62" height="20" rx="6" fill="${HEX.accent}" fill-opacity=".16"/>`
    + `<text x="${L + 31}" y="30" text-anchor="middle" font-size="10.5" font-weight="400" letter-spacing="1.1" fill="${HEX.accent}">GENESIS</text>`
    + `<text x="${L + 74}" y="31" font-size="15" font-weight="600" class="t1">${x(name)}</text>`
    + `<text x="${R}" y="31" text-anchor="end" font-size="12.5" class="t2">${x(right)}</text>`
    + segs
    + `<text x="${L}" y="78" font-size="12" class="t3">${x(meta)}</text>`
    + `</svg>`
  return { svg, height: ht }
}

// ---------- sample data for the gallery pane ----------
const SAMPLE_VENTURE: Venture = { sprintId: 'sprint-2026-12-04-sales-docs-assistant-pilot', name: 'Sales docs assistant pilot', idea: null, folder: 'company/ventures/sprint-2026-12-04-sales-docs-assistant-pilot', mode: 'test' }
const SAMPLES: [string, Record<string, any>, Record<string, any> | null, boolean, boolean][] = [
  ['readiness', {}, { modes: { simulated: { ready: true }, test: { ready: true, missing: [] }, live: { ready: false, missing: ['postal_address', 'dkim', 'dmarc'] } } }, false, false],
  ['begin_sprint', { name: 'Sales docs assistant pilot', idea: "A fixed-price two-week pilot that turns a B2B company's sales documents into an AI assistant their sales team can ask questions." }, { company_dir: SAMPLE_VENTURE.folder, run_mode: 'test' }, false, false],
  ['post_feed', { agent: 'atlas', text: 'Plan written. Research is next: competitors, what pilots like this sell for, and who signs off on them.' }, null, false, false],
  ['record_research', { agent: 'research', claim: 'Mid-size sales teams already pay for enablement tools, but few have their own documents wired into an assistant.', status: 'supported', confidence: 'medium', category: 'demand' }, null, false, false],
  ['record_critique', { agent: 'critic', summary: 'Demand evidence is thin: no buyer has named a price yet, and two of the cited sources are vendor blogs.', recommendation: 'validate cheaply' }, null, false, false],
  ['record_evaluation', { agent: 'evaluator', aggregate_score: 68, recommendation: 'VALIDATE CHEAPLY', summary: 'Strong fit with existing delivery capability; buyer willingness to pay is unproven.' }, null, false, false],
  ['record_decision', { agent: 'decision', outcome: 'VALIDATE CHEAPLY', rationale: 'Sell three paid pilots to warm contacts before building a product.' }, null, false, false],
  ['deploy_site', { agent: 'product' }, null, true, false],
  ['create_stripe_product', { agent: 'finance', name: 'Two-week pilot', amount_usd: 4900, interval: 'one time' }, null, false, false],
  ['draft_email', { agent: 'growth', to: 'head.of.sales@example.com', subject: 'Your sales playbook, answerable' }, { review: { pass: true } }, false, false],
  ['charge_customer', { agent: 'finance', amount_usd: 4900, customer: 'First pilot customer' }, null, false, false],
]

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'genesis-look', description: 'Show every Genesis card style in a pane' })
    if (AUTO_OPEN_GALLERY) void $.ui.open({ id: GALLERY, title: 'Genesis card styles' })
    return next(e)
  })
  on('command.run', { command: 'genesis-look' }, async $ => {
    await $.ui.open({ id: GALLERY, title: 'Genesis card styles' })
    return { text: 'Opened the Genesis card styles.' }
  })

  // Remember this chat's venture and how far the sprint has got. Reads the result; never changes it.
  on('tool.call', async ($, e, next) => {
    const done = await next(e)
    if (typeof e.tool !== 'string' || !e.tool.startsWith(PREFIX)) return done
    const name = e.tool.slice(PREFIX.length)
    try {
      if (done.deny === undefined && done.isError !== true) {
        const r = parsed(done.result)
        if ((name === 'begin_sprint' || name === 'use_venture') && r?.sprint_id) {
          const v: Venture = { sprintId: String(r.sprint_id), name: str((e as any).name ?? r.sprint_id, 60), idea: (e as any).idea ? str((e as any).idea, 160) : null, folder: r.company_dir ? String(r.company_dir) : null, mode: r.run_mode ? String(r.run_mode) : null }
          await update($, venture, () => v)
          await update($, stage, () => 0)
          $.ui.status(`Genesis · ${v.name}`)
        }
        const s = STAGE_OF[name]
        if (s !== undefined) await update($, stage, (cur) => Math.max(cur, s))
        if (name === 'record_decision' && r) {
          const o = String((e as any).outcome ?? r.outcome ?? '').toUpperCase()
          $.ui.toast(/PROCEED/.test(o) ? 'Decision: proceed' : /VALIDATE/.test(o) ? 'Decision: validate cheaply first' : `Decision: ${cap(o)}`)
        }
        if (name === 'charge_customer') $.ui.toast('First charge recorded (test mode)')
        if (name === 'record_payment') $.ui.toast('Payment received')
      }
    } catch { /* display only: a failure here must never change the call's result */ }
    return done
  }).catch(($, e, next) => next(e))

  // StepCard under each Genesis tool row.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const tool = e.props.tool
    if (typeof tool !== 'string' || !tool.startsWith(PREFIX)) return next(e)
    const name = tool.slice(PREFIX.length)
    const input = (e.props.input && typeof e.props.input === 'object' ? e.props.input : {}) as Record<string, any>
    const c = step(name, input, parsed(e.props.output), e.props.isRunning, e.props.isErrored)
    const row = await next(e)
    if (!c) return row
    const els = $.ui.resolve(e) as any
    const { Box, Text } = els
    if (e.surface !== 'terminal') {
      const { svg, height } = cardSvg(c, e.props.isErrored)
      return (
        <Box flexDirection="column">
          {row}
          <Box marginLeft={2}><els.Svg source={svg} alt={`${c.role}: ${c.title}${c.status ? ` (${c.status.label})` : ''}${c.body ? `. ${c.body}` : ''}`} width={W} height={height} /></Box>
        </Box>
      )
    }
    const frame = KEY[e.props.isErrored ? 'danger' : c.frame ?? 'neutral']
    const meta = (c.meta ?? []).filter(Boolean)
    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="column" borderStyle="round" borderColor={frame} paddingX={1} marginLeft={2}>
          <Box justifyContent="space-between">
            <Text><Text color="inactive" bold>{c.role}</Text><Text bold>  {c.title}</Text></Text>
            {c.status ? <Text color={KEY[c.status.tone] === 'subtle' ? 'inactive' : KEY[c.status.tone]}>{c.status.label}</Text> : null}
          </Box>
          {c.body ? <Text>{c.body}</Text> : null}
          {meta.length ? <Text dimColor>{meta.join('  ·  ')}</Text> : null}
        </Box>
      </Box>
    )
  })

  // VentureBand above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, venture)
    if (!v || (await read($, isHidden)) || e.props.hasSurvey) return next(e)
    const s = await read($, stage)
    const els = $.ui.resolve(e) as any
    const { Box, Text, Button } = els
    if (e.surface !== 'terminal') {
      const { svg, height } = bandSvg(v, s)
      return (
        <Box flexDirection="row" alignItems="center" gap={1}>
          <els.Svg source={svg} alt={`Genesis venture ${v.name}: step ${s + 1} of ${STAGES.length}, ${STAGES[s]}`} width={W} height={height} />
          <Button key="hide" label="Hide" onPress={() => update($, isHidden, () => true)} />
        </Box>
      )
    }
    const track = STAGES.map((_, i) => (i < s ? '━━' : i === s ? '━●' : '──')).join('')
    return (
      <Box borderStyle="round" borderColor="subtle" paddingX={1} flexDirection="column">
        <Box justifyContent="space-between">
          <Text><Text color={KEY.accent}>GENESIS</Text><Text bold>  {v.name}</Text></Text>
          <Button key="hide" label="Hide" onPress={() => update($, isHidden, () => true)} />
        </Box>
        <Text><Text color={KEY.accent}>{track}</Text><Text bold>  {STAGES[s]}</Text><Text dimColor>  step {s + 1} of {STAGES.length}</Text></Text>
        <Text dimColor>Board {BOARD}{v.folder ? `  ·  ${v.folder}/` : ''}</Text>
      </Box>
    )
  })

  // The gallery: every card style with sample data, to review the design in one place.
  on('ui.render', { component: 'Pane', requestId: GALLERY }, async ($, e) => {
    const els = $.ui.resolve(e) as any
    const { Box, Text } = els
    if (e.surface === 'terminal') return <Text dimColor>The card gallery draws in the desktop app.</Text>
    const band = bandSvg(SAMPLE_VENTURE, 6)
    return (
      <Box flexDirection="column" gap={1}>
        <els.Svg source={band.svg} alt="Venture band sample" width={W} height={band.height} />
        {SAMPLES.map(([n, a, r, running, err], i) => {
          const c = step(n, a, r, running, err)
          if (!c) return null
          const { svg, height } = cardSvg(c, err)
          return <els.Svg key={`s${i}`} source={svg} alt={`${c.role}: ${c.title}`} width={W} height={height} />
        })}
      </Box>
    )
  })
}
