/**
 * Zpětné volání z landing page /konzultace.
 *
 * Návštěvník vyplní číslo a výslovně souhlasí, že mu ihned zavolá
 * AI hlasový asistent. Teprve potom Worker volá ElevenLabs.
 *
 * ŽÁDNÝ KLÍČ SE NESMÍ DOSTAT DO KLIENTSKÉHO KÓDU. ELEVENLABS_* čteme
 * jen z env. Když v náhledu ještě nejsou, vrátíme srozumitelnou chybu
 * a Worker nespadne.
 */

import type {Env} from './index'
import {SANITY_PROJECT_ID} from '../src/lib/konfigurace'

const PREFERENCE = ['osobne', 'online'] as const
type Preference = (typeof PREFERENCE)[number]

const PREFERENCE_POPIS: Record<Preference, string> = {
  osobne: 'Osobně v Krkonoších',
  online: 'Online',
}

const LIMIT_ODESLANI = 3
const LIMIT_OKNO_SEKUND = 60 * 60
const MAX_DELKA = 200
const MAX_TELO = 8_192

const ELEVENLABS_URL = 'https://api.elevenlabs.io/v1/convai/twilio/outbound-call'

function odpoved(telo: unknown, status = 200): Response {
  return new Response(JSON.stringify(telo), {
    status,
    headers: {'content-type': 'application/json; charset=utf-8'},
  })
}

function text(hodnota: unknown): string | undefined {
  if (typeof hodnota !== 'string') return undefined
  const cisty = hodnota.trim().slice(0, MAX_DELKA)
  return cisty.length > 0 ? cisty : undefined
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
    return odpoved({ok: false, chyba: 'Vyplňte prosím jméno nebo firmu.'}, 400)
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

  const preference = text(data.preference) as Preference | undefined
  if (!preference || !PREFERENCE.includes(preference)) {
    return odpoved({ok: false, chyba: 'Vyberte prosím, zda preferujete osobní schůzku, nebo online.'}, 400)
  }

  if (!jeSouhlas(data.consent)) {
    return odpoved(
      {
        ok: false,
        chyba: 'Bez souhlasu s hovorem AI asistenta vám zavolat nemůžeme.',
      },
      400,
    )
  }

  const web = text(data.web) ?? ''

  const apiKlic = env.ELEVENLABS_API_KEY?.trim()
  const agentId = env.ELEVENLABS_AGENT_ID?.trim()
  const cisloId = env.ELEVENLABS_AGENT_PHONE_NUMBER_ID?.trim()

  if (!apiKlic || !agentId || !cisloId) {
    console.warn('ElevenLabs není nastavené: chybí ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID nebo ELEVENLABS_AGENT_PHONE_NUMBER_ID.')
    return odpoved(
      {
        ok: false,
        konfigurace: false,
        chyba:
          'Zpětné volání teď není zapnuté. Napište nám prosím na info@matlok.cz, nebo zavolejte na číslo v patičce.',
      },
      503,
    )
  }

  const ip = request.headers.get('cf-connecting-ip') ?? 'neznama'
  if (env.RATE_LIMIT) {
    const klicIp = `callback:ip:${await otisk(ip, SANITY_PROJECT_ID)}`
    const klicTel = `callback:tel:${await otisk(telefon, SANITY_PROJECT_ID)}`
    if ((await prekrocenLimit(env, klicIp)) || (await prekrocenLimit(env, klicTel))) {
      return odpoved(
        {
          ok: false,
          chyba: 'Z tohoto čísla nebo připojení už volání nedávno odešlo. Zkuste to prosím za hodinu.',
        },
        429,
      )
    }
  }

  let volani: Response
  try {
    volani = await fetch(ELEVENLABS_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'xi-api-key': apiKlic,
      },
      body: JSON.stringify({
        agent_id: agentId,
        agent_phone_number_id: cisloId,
        to_number: telefon,
        conversation_initiation_client_data: {
          dynamic_variables: {
            name: jmeno,
            company: jmeno,
            website: web,
            preference: PREFERENCE_POPIS[preference],
          },
        },
      }),
    })
  } catch (chyba) {
    console.error('Volání ElevenLabs selhalo:', chyba)
    return odpoved(
      {ok: false, chyba: 'Hovor se teď nepodařilo spojit. Zkuste to prosím za chvíli, nebo nám napište na info@matlok.cz.'},
      502,
    )
  }

  let telo: {success?: boolean; conversation_id?: string; message?: string} | null = null
  try {
    telo = (await volani.json()) as {success?: boolean; conversation_id?: string; message?: string}
  } catch {
    telo = null
  }

  if (!volani.ok || telo?.success === false) {
    console.error('ElevenLabs odmítl odchozí hovor:', volani.status, telo?.message ?? 'bez těla')
    return odpoved(
      {ok: false, chyba: 'Hovor se teď nepodařilo spojit. Zkuste to prosím za chvíli, nebo nám napište na info@matlok.cz.'},
      502,
    )
  }

  if (telo?.conversation_id) {
    console.log('AI callback spuštěn:', telo.conversation_id)
  }

  return odpoved({ok: true})
}
