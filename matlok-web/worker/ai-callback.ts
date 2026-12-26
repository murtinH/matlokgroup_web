/**
 * Poptávka konzultace z landing page /konzultace.
 *
 * Po validaci se lead vždy nejdřív uloží do Sanity a pošle se notifikace
 * přes Resend — stejně jako u POST /api/poptavka. Teprve potom, a jen
 * když jsou vyplněné všechny tři proměnné ElevenLabs, Worker zkusí
 * odchozí hovor. Když ElevenLabs není zapnuté nebo hovor selže, lead
 * už je uložený a návštěvník dostane potvrzení, ne chybu.
 *
 * ŽÁDNÝ KLÍČ SE NESMÍ DOSTAT DO KLIENTSKÉHO KÓDU. Klíče čteme jen z env.
 */

import type {Env} from './index'
import {SANITY_API_VERZE, SANITY_DATASET, SANITY_PROJECT_ID} from '../src/lib/konfigurace'

const PREFERENCE = ['osobne', 'online', 'telefonicky'] as const
type Preference = (typeof PREFERENCE)[number]

const PREFERENCE_POPIS: Record<Preference, string> = {
  osobne: 'Osobně (v ČR)',
  online: 'Online (videohovor)',
  telefonicky: 'Telefonicky',
}

const LIMIT_ODESLANI = 3
const LIMIT_OKNO_SEKUND = 60 * 60
const MAX_DELKA = 200
const MAX_POZNAMKA = 2000
const MAX_TELO = 8_192

const ELEVENLABS_URL = 'https://api.elevenlabs.io/v1/convai/twilio/outbound-call'

const ZPRAVA_ULOZENO = 'Děkujeme, vaši poptávku máme uloženou a brzy se vám ozveme.'
const ZPRAVA_HOVOR = 'Děkujeme. Náš asistent vám právě volá, aby s vámi domluvil konzultaci.'

function odpoved(telo: unknown, status = 200): Response {
  return new Response(JSON.stringify(telo), {
    status,
    headers: {'content-type': 'application/json; charset=utf-8'},
  })
}

function text(hodnota: unknown, max = MAX_DELKA): string | undefined {
  if (typeof hodnota !== 'string') return undefined
  const cisty = hodnota.trim().slice(0, max)
  return cisty.length > 0 ? cisty : undefined
}

function jeEmail(hodnota: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(hodnota)
}

function jeSouhlas(hodnota: unknown): boolean {
  return hodnota === true || hodnota === 'true' || hodnota === 'on' || hodnota === '1'
}

/**
 * Česká čísla na E.164. „702 020 751“ i „+420 702 020 751“ skončí
 * jako +420702020751. Cizí čísla projdou, jen když už jsou v E.164.
 */
export function normalizujTelefon(vstup: string): string | null {
  let s = vstup.trim().replace(/[\s()./-]/g, '')
  if (s.startsWith('00')) s = `+${s.slice(2)}`

  if (!s.startsWith('+')) {
    const cislice = s.replace(/\D/g, '')
    if (cislice.length === 9) s = `+420${cislice}`
    else if (cislice.startsWith('420') && cislice.length === 12) s = `+${cislice}`
    else return null
  }

  if (!/^\+[1-9]\d{7,14}$/.test(s)) return null

  // České číslo má po předvolbě přesně devět číslic.
  if (s.startsWith('+420') && !/^\+420\d{9}$/.test(s)) return null

  return s
}

async function otisk(hodnota: string, projectId: string): Promise<string> {
  const data = new TextEncoder().encode(`${projectId}:${hodnota}`)
  const hash = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(hash)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function nactiTelo(request: Request): Promise<Record<string, unknown> | null> {
  const delka = Number(request.headers.get('content-length') ?? '0')
  if (delka > MAX_TELO) return null

  const typ = request.headers.get('content-type') ?? ''

  try {
    if (typ.includes('application/json')) {
      const raw = await request.text()
      if (raw.length > MAX_TELO) return null
      const data = JSON.parse(raw) as unknown
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      return data as Record<string, unknown>
    }

    const form = await request.formData()
    const out: Record<string, unknown> = {}
    for (const [klic, hodnota] of form.entries()) {
      if (typeof hodnota === 'string') out[klic] = hodnota
    }
    return out
  } catch {
    return null
  }
}

async function prekrocenLimit(env: Env, klic: string): Promise<boolean> {
  if (!env.RATE_LIMIT) return false
  const dosud = Number((await env.RATE_LIMIT.get(klic)) ?? '0')
  if (dosud >= LIMIT_ODESLANI) return true
  await env.RATE_LIMIT.put(klic, String(dosud + 1), {expirationTtl: LIMIT_OKNO_SEKUND})
  return false
}

function elevenLabsNastaveno(env: Env): {
  apiKlic: string
  agentId: string
  cisloId: string
} | null {
  const apiKlic = env.ELEVENLABS_API_KEY?.trim()
  const agentId = env.ELEVENLABS_AGENT_ID?.trim()
  const cisloId = env.ELEVENLABS_AGENT_PHONE_NUMBER_ID?.trim()
  if (!apiKlic || !agentId || !cisloId) return null
  return {apiKlic, agentId, cisloId}
}

async function ulozLead(env: Env, lead: Record<string, unknown>): Promise<boolean> {
  const zapis = await fetch(
    `https://${SANITY_PROJECT_ID}.api.sanity.io/v${SANITY_API_VERZE}/data/mutate/${SANITY_DATASET}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${env.SANITY_WRITE_TOKEN}`,
      },
      body: JSON.stringify({mutations: [{create: lead}]}),
    },
  )

  if (!zapis.ok) {
    console.error('Zápis poptávky z /konzultace do Sanity selhal:', zapis.status, await zapis.text())
    return false
  }
  return true
}

async function posliNotifikaci(env: Env, lead: Record<string, unknown>, jmeno: string): Promise<void> {
  if (!env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY není nastavený, notifikace se neodesílá.')
    return
  }

  const dotaz = encodeURIComponent('*[_id == "siteSettings"][0]{notifikacniEmail, email}')
  const nastaveni = await fetch(
    `https://${SANITY_PROJECT_ID}.apicdn.sanity.io/v${SANITY_API_VERZE}/data/query/${SANITY_DATASET}?query=${dotaz}`,
  ).then((r) => r.json() as Promise<{result?: {notifikacniEmail?: string; email?: string}}>)

  const prijemce = nastaveni.result?.notifikacniEmail ?? nastaveni.result?.email
  if (!prijemce) {
    console.warn('V siteSettings není adresa pro notifikace.')
    return
  }

  const radky = Object.entries(lead)
    .filter(([klic]) => klic !== '_type')
    .map(([klic, hodnota]) => `${klic}: ${Array.isArray(hodnota) ? hodnota.join(', ') : String(hodnota)}`)

  const telo: Record<string, unknown> = {
    from: 'Web Matlok Group <web@matlok.cz>',
    to: [prijemce],
    subject: `Poptávka – konzultace z /konzultace – ${jmeno}`,
    text: radky.join('\n'),
  }
  if (typeof lead.email === 'string' && lead.email) {
    telo.reply_to = lead.email
  }

  const odeslani = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.RESEND_API_KEY}`,
    },
    body: JSON.stringify(telo),
  })

  if (!odeslani.ok) {
    throw new Error(`Resend odpověděl ${odeslani.status}: ${await odeslani.text()}`)
  }
}

async function spustHovor(
  nastaveni: {apiKlic: string; agentId: string; cisloId: string},
  udaje: {jmeno: string; firma: string; telefon: string; web: string; preference: Preference},
): Promise<boolean> {
  let volani: Response
  try {
    volani = await fetch(ELEVENLABS_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'xi-api-key': nastaveni.apiKlic,
      },
      body: JSON.stringify({
        agent_id: nastaveni.agentId,
        agent_phone_number_id: nastaveni.cisloId,
        to_number: udaje.telefon,
        conversation_initiation_client_data: {
          dynamic_variables: {
            name: udaje.jmeno,
            company: udaje.firma,
            website: udaje.web,
            preference: PREFERENCE_POPIS[udaje.preference],
          },
        },
      }),
    })
  } catch (chyba) {
    console.error('Volání ElevenLabs selhalo:', chyba)
    return false
  }

  let telo: {success?: boolean; conversation_id?: string; message?: string} | null = null
  try {
    telo = (await volani.json()) as {success?: boolean; conversation_id?: string; message?: string}
  } catch {
    telo = null
  }

  if (!volani.ok || telo?.success === false) {
    console.error('ElevenLabs odmítl odchozí hovor:', volani.status, telo?.message ?? 'bez těla')
    return false
  }

  if (telo?.conversation_id) {
    console.log('AI callback spuštěn:', telo.conversation_id)
  }
  return true
}

export async function zpracujAiCallback(request: Request, env: Env): Promise<Response> {
  const data = await nactiTelo(request)
  if (!data) {
    return odpoved({ok: false, chyba: 'Neplatný formát požadavku.'}, 400)
  }

  // Past na roboty. Vyplněné skryté pole = spam, tváříme se jako úspěch.
  if (text(data.website)) {
    return odpoved({ok: true})
  }

  const jmeno = text(data.jmeno)
  if (!jmeno) {
    return odpoved({ok: false, chyba: 'Vyplňte prosím jméno.'}, 400)
  }

  const telefonSurovy = text(data.telefon)
  if (!telefonSurovy) {
    return odpoved({ok: false, chyba: 'Vyplňte prosím telefonní číslo.'}, 400)
  }

  const telefon = normalizujTelefon(telefonSurovy)
  if (!telefon) {
    return odpoved(
      {ok: false, chyba: 'Zkontrolujte prosím telefon. Zadejte české číslo, například 702 020 751.'},
      400,
    )
  }

  const email = text(data.email)
  if (email && !jeEmail(email)) {
    return odpoved({ok: false, chyba: 'Zkontrolujte prosím e-mail.'}, 400)
  }

  const preference = text(data.preference) as Preference | undefined
  if (!preference || !PREFERENCE.includes(preference)) {
    return odpoved({ok: false, chyba: 'Vyberte prosím formu konzultace.'}, 400)
  }

  if (!jeSouhlas(data.consent)) {
    return odpoved(
      {
        ok: false,
        chyba: 'Bez souhlasu se zpětným zavoláním vám konzultaci domluvit nemůžeme.',
      },
      400,
    )
  }

  const firma = text(data.firma)
  const web = text(data.web) ?? ''
  const poznamka = text(data.poznamka, MAX_POZNAMKA)

  const ip = request.headers.get('cf-connecting-ip') ?? 'neznama'
  if (env.RATE_LIMIT) {
    const klicIp = `callback:ip:${await otisk(ip, SANITY_PROJECT_ID)}`
    const klicTel = `callback:tel:${await otisk(telefon, SANITY_PROJECT_ID)}`
    if ((await prekrocenLimit(env, klicIp)) || (await prekrocenLimit(env, klicTel))) {
      return odpoved(
        {
          ok: false,
          chyba: 'Z tohoto čísla nebo připojení už poptávka nedávno odešla. Zkuste to prosím za hodinu.',
        },
        429,
      )
    }
  }

  const lead: Record<string, unknown> = {
    _type: 'lead',
    zamer: 'konzultace',
    zdroj: '/konzultace',
    jmeno,
    firma,
    email,
    telefon,
    web: web || undefined,
    preference: PREFERENCE_POPIS[preference],
    zprava: poznamka,
    vytvoreno: new Date().toISOString(),
  }

  for (const klic of Object.keys(lead)) {
    if (lead[klic] === undefined) delete lead[klic]
  }

  // Stejné pořadí jako u /api/poptavka: nejdřív Sanity, potom e-mail.
  // Kdyby zápis selhal, návštěvník to musí vědět. E-mail se smí nepovést.
  const ulozeno = await ulozLead(env, lead)
  if (!ulozeno) {
    return odpoved({ok: false, chyba: 'Poptávku se nepodařilo uložit. Zkuste to prosím znovu.'}, 502)
  }

  try {
    await posliNotifikaci(env, lead, jmeno)
  } catch (chyba) {
    console.error('Notifikační e-mail se nepodařilo odeslat:', chyba)
  }

  const eleven = elevenLabsNastaveno(env)
  if (!eleven) {
    console.warn(
      'ElevenLabs není nastavené: chybí ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID nebo ELEVENLABS_AGENT_PHONE_NUMBER_ID. Lead z /konzultace je uložený.',
    )
    return odpoved({ok: true, mode: 'lead_saved', message: ZPRAVA_ULOZENO})
  }

  const hovorOk = await spustHovor(eleven, {
    jmeno,
    firma: firma ?? jmeno,
    telefon,
    web,
    preference,
  })

  if (!hovorOk) {
    return odpoved({ok: true, mode: 'lead_saved', message: ZPRAVA_ULOZENO})
  }

  return odpoved({ok: true, mode: 'call_started', message: ZPRAVA_HOVOR})
}
