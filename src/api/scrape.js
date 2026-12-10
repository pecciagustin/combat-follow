import { matchesFighterFilter, divisionLabel } from '../../lib/division.js'

const PROXY_BASE = '/api/fetch?url='

// Matchlist pages are server-side rendered and CORS-enabled — fetch directly from browser
// bjjcompsystem excluded: must go through server proxy to avoid mobile UA / Cloudflare issues
function isDirectFetchable(url) {
  return url.includes('/schedule/matchlist')
}

// ── BJJ Comp System parser (IBJJF) ────────────────────
// Fetched directly — server-side rendered, no Cloudflare issues
function parseBjjCompSystem(html, fighterName) {
  const nameLower = fighterName.toLowerCase()

  // Extract all fights with their data
  const fightBlocks = []
  const fightRe = /FIGHT\s+(\d+):<\/span>\s*Mat\s+(\d+)<\/div>\s*<div[^>]*>([^<]+)<\/div>/g
  let fm
  while ((fm = fightRe.exec(html)) !== null) {
    const fightNum = fm[1], mat = fm[2]
    const rawTime = fm[3].trim()
    const t = rawTime.match(/at\s+(\d+):(\d+)\s*(AM|PM)/i)
    let time = null
    if (t) {
      let h = parseInt(t[1])
      const period = t[3].toUpperCase()
      if (period === 'PM' && h !== 12) h += 12
      if (period === 'AM' && h === 12) h = 0
      time = `${String(h).padStart(2, '0')}:${t[2]}`
    }
    const blockStart = fm.index
    const blockEnd = fightRe.lastIndex + 1500
    const block = html.slice(blockStart, Math.min(html.length, blockEnd))
    const names = [...block.matchAll(/class='match-card__competitor-name'>([^<]+)</g)]
      .map(m => m[1].trim())
      .filter((n, i, arr) => arr.indexOf(n) === i)
    // Detect if fight is decided: loser gets 'match-competitor--loser' class
    const isDecided = block.includes('match-competitor--loser')
    fightBlocks.push({ fightNum, mat, time, names, isDecided })
  }

  // Find this fighter's fights (exclude "ghost" entries with 3+ names)
  const fighterFights = fightBlocks
    .filter(b => b.names.length <= 2 && b.names.some(n => n.toLowerCase().includes(nameLower)))
    .sort((a, b) => parseInt(a.fightNum) - parseInt(b.fightNum))

  if (!fighterFights.length) return null

  // Pick next fight: first undecided fight (chronological order)
  // If all decided (fighter won all), pick last one
  const undecided = fighterFights.filter(b => !b.isDecided)
  const best = undecided.length
    ? undecided[0]                              // next fight to happen
    : fighterFights[fighterFights.length - 1]  // all done, show last

  const opponent = best.names.find(n => !n.toLowerCase().includes(nameLower)) || null

  // Category from page title
  const catMatch = html.match(/tournament-category__title[^>]*>\s*([^<]+)/)
  const category = catMatch ? catMatch[1].trim() : null

  // Placement from results table
  let status = 'upcoming'
  const rankMatch = html.match(new RegExp(`<td>(\\d+)</td>\\s*<td><a[^>]*>${fighterName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'))
  if (rankMatch) status = 'finished'

  return {
    time: best.time,
    mat: best.mat,
    fight: best.fightNum,
    opponent,
    category,
    status,
    fights: [],
  }
}

function fetchWithTimeout(input, init, ms = 10000) {
  const controller = new AbortController()
  const id = setTimeout(() => controller.abort(), ms)
  return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(id))
}

async function fetchPageText(url, retries = 2) {
  if (isDirectFetchable(url)) {
    const res = await fetchWithTimeout(url, { credentials: 'omit', cache: 'no-store' }, 8000)
    if (!res.ok) throw new Error(`Fetch failed: ${res.status}`)
    return res.text()
  }
  // Non-matchlist: use Vercel proxy
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(PROXY_BASE + encodeURIComponent(url), {}, 12000)
      if (res.status === 429) {
        if (attempt < retries) { await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); continue }
        throw new Error('Proxy rate limited (429)')
      }
      if (!res.ok) throw new Error(`Proxy fetch failed: ${res.status}`)
      const text = await res.text()
      if (text.includes('cf_chl_opt') || text.includes('Just a moment')) {
        throw new Error('Cloudflare: este evento requiere acceso directo al sitio')
      }
      return text
    } catch (err) {
      if (attempt < retries) await new Promise(r => setTimeout(r, 1500 * (attempt + 1)))
      else throw err
    }
  }
}

// ── Matchlist HTML parser ─────────────────────────────
// AJP/Smoothcomp matchlist pages are server-side rendered and CORS-enabled.
// Structure per match: category-row div → number div (4-42) → eta div (13:38) → participant spans
function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&ntilde;/g, 'ñ')
    .replace(/&Ntilde;/g, 'Ñ')
    .replace(/&aacute;/g, 'á').replace(/&Aacute;/g, 'Á')
    .replace(/&eacute;/g, 'é').replace(/&Eacute;/g, 'É')
    .replace(/&iacute;/g, 'í').replace(/&Iacute;/g, 'Í')
    .replace(/&oacute;/g, 'ó').replace(/&Oacute;/g, 'Ó')
    .replace(/&uacute;/g, 'ú').replace(/&Uacute;/g, 'Ú')
    .replace(/&uuml;/g, 'ü').replace(/&Uuml;/g, 'Ü')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code)))
}

function parseMatchlistHtml(html, fighterName, discipline, division) {
  const nameLower = fighterName.toLowerCase()

  const numbers      = [...html.matchAll(/<div class="number">([^<]+)<\/div>/g)].map(m => ({ pos: m.index, ref: m[1].trim() }))
  const etas         = [...html.matchAll(/class="eta[^"]*">(\d{1,2}:\d{2})<\/div>/g)].map(m => ({ pos: m.index, time: m[1] }))
  const runningPos   = [...html.matchAll(/class="eta[^"]*">Running<\/div>/gi)].map(m => m.index)
  const finishedPos  = [...html.matchAll(/class="eta[^"]*">Finished<\/div>/gi)].map(m => m.index)
  const participants = [...html.matchAll(/class="participant[^"]*">\s*([^\n<]+)/g)].map(m => ({ pos: m.index, name: decodeHtmlEntities(m[1].trim()) }))
  const categories   = [...html.matchAll(/class="category-row">\s*([^\n<]+)/g)].map(m => ({ pos: m.index, cat: m[1].trim() }))

  const fighterOccurrences = participants.filter(p => p.name.toLowerCase().includes(nameLower))
  if (!fighterOccurrences.length) return null

  // Filter by discipline (GI/NoGi) first if needed
  let candidates = fighterOccurrences
  if (fighterOccurrences.length > 1 && (discipline || division)) {
    const filtered = fighterOccurrences.filter(occ => {
      const nearCat = categories.filter(c => c.pos < occ.pos).pop()
      if (!nearCat) return false
      return matchesFighterFilter(decodeHtmlEntities(nearCat.cat), { division, discipline })
    })
    if (filtered.length) candidates = filtered
  }

  // Among candidates: prefer the one with an upcoming ETA (time assigned)
  // If none have an ETA, take the LAST one (most advanced in tournament)
  // Priority: Running > has ETA (upcoming) > last match overall
  const isRunning = occ => {
    const nearNum = numbers.filter(n => n.pos < occ.pos).pop()
    return runningPos.some(p => p < occ.pos && p > (nearNum?.pos || 0))
  }
  const isFinished = occ => {
    const nearNum = numbers.filter(n => n.pos < occ.pos).pop()
    return finishedPos.some(p => p < occ.pos && p > (nearNum?.pos || 0))
  }
  const withRunning = candidates.filter(isRunning)
  const withEta = candidates.filter(occ => !isFinished(occ) && !isRunning(occ) && etas.some(e => e.pos < occ.pos && e.pos > (numbers.filter(n => n.pos < occ.pos).pop()?.pos || 0)))
  const best = withRunning.length
    ? withRunning[withRunning.length - 1]  // running match = highest priority
    : withEta.length
    ? withEta[0]                           // first upcoming match with time
    : candidates[candidates.length - 1]    // last match overall (most advanced)

  const nearNum     = numbers.filter(n => n.pos < best.pos).pop()
  const nearEta     = etas.filter(e => e.pos < best.pos).pop()
  const opponent    = participants
    .filter(p => p.pos > (nearNum?.pos || 0) && p.pos !== best.pos)
    .find(p => !p.name.toLowerCase().includes(nameLower))

  // Extract category from nearest category-row
  const nearCat = categories.filter(c => c.pos < best.pos).pop()

  const status = isRunning(best) ? 'live' : isFinished(best) ? 'finished' : 'upcoming'

  return {
    time:     nearEta?.time || (isRunning(best) ? 'En curso' : null),
    mat:      nearNum ? nearNum.ref.split('-')[0] : null,
    fight:    nearNum ? nearNum.ref.split('-')[1] : null,
    opponent: opponent?.name || null,
    category: nearCat?.cat?.replace(/\s*\(Day \d+\)/i, '').replace(/&#039;/g, "'").replace(/&amp;/g, '&').trim() || null,
    status,
  }
}

function deriveMatchlistUrl(fighter) {
  const firstName = encodeURIComponent(fighter.name.split(' ')[0].toLowerCase())
  const addSearch = url => `${url}?search=${firstName}&club=&catid=0&mat=&country=`

  if (fighter.matchlistUrl) {
    const url = fighter.matchlistUrl
    return url.includes('search=') ? url : addSearch(url.split('?')[0])
  }
  const url = fighter.bracketUrl || ''
  if (url.includes('/schedule/matchlist')) {
    return url.includes('search=') ? url : addSearch(url.split('?')[0])
  }
  const m = url.match(/(https?:\/\/[^/]+\/(?:[a-z]{2}\/)?event\/\d+)/)
  if (m) return addSearch(`${m[1]}/schedule/matchlist`)
  return url
}

function extractSmooothcompEventBase(url) {
  const m = url.match(/(https?:\/\/[^/]+\/(?:[a-z]{2}\/)?event\/\d+)/)
  return m ? m[1] : null
}

// Smoothcomp and its white-label instances (e.g. AJP / ajptour.com) share the
// same /schedule/new JSON API (CORS-enabled). Their matchlist HTML page, by
// contrast, is behind a Cloudflare challenge, so it must be read via the JSON
// API, not scraped directly. bjjcompsystem (IBJJF) is NOT a Smoothcomp instance.
function isSmoothcompApiUrl(url) {
  return !!url && !url.includes('bjjcompsystem.com') && (/smoothcomp\.com/.test(url) || /ajptour\.com/.test(url))
}

// Format a Smoothcomp `estimated_start` ISO string to local "HH:MM" (or null).
function fmtTime(estimatedStart) {
  if (!estimatedStart) return null
  const d = new Date(estimatedStart)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// Map a Smoothcomp match `state` to our status vocabulary.
function stateToStatus(state) {
  if (state === 'running') return 'live'
  if (state === 'finished' || state === 'decided' || state === 'wo') return 'finished'
  return 'upcoming'
}

async function fetchJson(url) {
  const res = await fetchWithTimeout(url, { credentials: 'omit', cache: 'no-store' }, 15000)
  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`)
  return res.json()
}

async function fetchSmooothcompEventData(eventBaseUrl) {
  const categories = await fetchJson(`${eventBaseUrl}/schedule/new/matcategories.json`)
  if (!categories?.length) throw new Error('No mat categories found')

  const allMatMatches = []
  await Promise.all(categories.map(async (cat) => {
    try {
      const mats = await fetchJson(`${eventBaseUrl}/schedule/new/mats.json/${cat.id}`)
      if (!mats?.length) return
      const matResults = await Promise.all(
        mats.map(async (mat) => {
          try {
            const matches = await fetchJson(`${eventBaseUrl}/schedule/new/mat/${mat.id}/matches.json`)
            return { mat, matches }
          } catch {
            return null
          }
        })
      )
      allMatMatches.push(...matResults.filter(Boolean))
    } catch { /* skip unavailable category */ }
  }))
  if (!allMatMatches.length) throw new Error('No mats found')
  return allMatMatches
}

function findFightByCoordInSmooothcompData(matData, mat, fightNum) {
  const matStr = String(mat)
  const fightStr = String(fightNum)
  const fullRef = `${matStr}-${fightStr}`

  for (const { mat: matObj, matches } of matData) {
    for (const match of matches) {
      const matchRef = String(match.mat_match_nr || '')
      const matName = String(matObj.name || '')
      const refMatches = matchRef === fullRef ||
        (matchRef === fightStr && (matName === matStr || matName.includes(matStr)))
      if (!refMatches) continue

      const seats = match.seats || []
      const state = match.state || 'seeded'
      const isFinished = ['finished', 'decided', 'wo'].includes(state)
      const isRunning = state === 'running'

      let time = null
      if (match.estimated_start) {
        const d = new Date(match.estimated_start)
        time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }

      return {
        time,
        mat: matStr,
        fight: fightStr,
        fighters: seats.map(s => s.name).filter(Boolean),
        category: match.group || null,
        status: isRunning ? 'live' : isFinished ? 'finished' : 'upcoming',
      }
    }
  }
  return null
}

function findFighterInSmooothcompData(matData, fighterName, discipline, division) {
  const nameLower = fighterName.toLowerCase()
  const fighterMatches = []

  for (const { mat, matches } of matData) {
    for (const match of matches) {
      const group = match.group || ''
      // Filter by division (exact bracket) or, failing that, by Gi/No-Gi
      if (!matchesFighterFilter(group, { division, discipline })) continue

      const seats = match.seats || []
      const fighterSeat = seats.find(s => (s.name || '').toLowerCase().includes(nameLower))
      if (!fighterSeat) continue

      const opponent = seats.find(s => s !== fighterSeat)?.name || null
      const state = match.state || 'seeded'
      const isFinished = state === 'finished' || state === 'decided' || state === 'wo'
      const isRunning = state === 'running'

      let time = null
      if (match.estimated_start) {
        const d = new Date(match.estimated_start)
        time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }

      fighterMatches.push({
        time,
        mat: mat.name || null,
        fight: match.mat_match_nr || String(match.match_nr),
        opponent,
        category: group || null,
        status: isRunning ? 'live' : isFinished ? 'finished' : 'upcoming',
        isFinished,
        isRunning,
        _start: match.estimated_start ? new Date(match.estimated_start).getTime() : null,
      })
    }
  }

  if (!fighterMatches.length) return null

  // Sort by estimated_start so we always pick the earliest upcoming fight
  fighterMatches.sort((a, b) => {
    if (!a._start && !b._start) return 0
    if (!a._start) return 1
    if (!b._start) return -1
    return a._start - b._start
  })

  const running = fighterMatches.find(m => m.isRunning)
  if (running) return { ...running, fights: [] }
  const upcoming = fighterMatches.find(m => !m.isFinished)
  if (upcoming) return { ...upcoming, fights: [] }
  return { ...fighterMatches[fighterMatches.length - 1], status: 'finished', fights: [] }
}

// ── Fight-by-coordinates parser (AJP/Smoothcomp) ────────
// Finds a specific mat-fight slot (e.g. "3-42") and returns whoever is assigned + time
function parseFightByCoords(html, mat, fightNum) {
  const ref = `${mat}-${fightNum}`
  const numbers      = [...html.matchAll(/<div class="number">([^<]+)<\/div>/g)].map(m => ({ pos: m.index, ref: m[1].trim() }))
  const etas         = [...html.matchAll(/class="eta[^"]*">(\d{1,2}:\d{2})<\/div>/g)].map(m => ({ pos: m.index, time: m[1] }))
  const runningPos   = [...html.matchAll(/class="eta[^"]*">Running<\/div>/gi)].map(m => m.index)
  const finishedPos  = [...html.matchAll(/class="eta[^"]*">Finished<\/div>/gi)].map(m => m.index)
  const participants = [...html.matchAll(/class="participant[^"]*">\s*([^\n<]+)/g)].map(m => ({ pos: m.index, name: m[1].trim() }))
  const categories   = [...html.matchAll(/class="category-row">\s*([^\n<]+)/g)].map(m => ({ pos: m.index, cat: m[1].trim() }))

  const slot = numbers.find(n => n.ref === ref)
  if (!slot) return null

  const nextSlot = numbers.find(n => n.pos > slot.pos)
  const slotEnd = nextSlot?.pos ?? html.length

  const slotParticipants = participants.filter(p => p.pos > slot.pos && p.pos < slotEnd)
  const nearEta = etas.filter(e => e.pos > slot.pos && e.pos < slotEnd)[0]
    || etas.filter(e => e.pos < slot.pos).pop()

  const isRunning = runningPos.some(p => p > slot.pos && p < slotEnd)
  const isFinished = finishedPos.some(p => p > slot.pos && p < slotEnd)
  const nearCat = categories.filter(c => c.pos < slot.pos).pop()

  const status = isRunning ? 'live' : isFinished ? 'finished' : 'upcoming'

  return {
    time: nearEta?.time || (isRunning ? 'En curso' : null),
    mat,
    fight: fightNum,
    fighters: slotParticipants.map(p => p.name).filter(Boolean),
    category: nearCat?.cat?.replace(/\s*\(Day \d+\)/i, '').replace(/&#039;/g, "'").replace(/&amp;/g, '&').trim() || null,
    status,
  }
}

// ── Fight-by-coordinates parser (bjjcompsystem) ──────────
function parseBjjFightByCoords(html, mat, fightNum) {
  const fightRe = /FIGHT\s+(\d+):<\/span>\s*Mat\s+(\d+)<\/div>\s*<div[^>]*>([^<]+)<\/div>/g
  let fm
  while ((fm = fightRe.exec(html)) !== null) {
    if (fm[1] !== String(fightNum) || fm[2] !== String(mat)) continue

    const rawTime = fm[3].trim()
    const t = rawTime.match(/at\s+(\d+):(\d+)\s*(AM|PM)/i)
    let time = null
    if (t) {
      let h = parseInt(t[1])
      const period = t[3].toUpperCase()
      if (period === 'PM' && h !== 12) h += 12
      if (period === 'AM' && h === 12) h = 0
      time = `${String(h).padStart(2, '0')}:${t[2]}`
    }

    const blockStart = fm.index
    const nextFightMatch = html.slice(blockStart + 1).search(/FIGHT\s+\d+:<\/span>/)
    const blockEnd = nextFightMatch >= 0 ? blockStart + 1 + nextFightMatch : Math.min(html.length, blockStart + 1500)
    const block = html.slice(blockStart, blockEnd)
    const names = [...block.matchAll(/class='match-card__competitor-name'>([^<]+)</g)]
      .map(m => m[1].trim())
      .filter((n, i, arr) => arr.indexOf(n) === i)
      .filter(n => !/winner of fight/i.test(n))

    const isDecided = block.includes('match-competitor--loser')
    const catMatch = html.match(/tournament-category__title[^>]*>\s*([^<]+)/)

    return {
      time,
      mat: String(mat),
      fight: String(fightNum),
      fighters: names,
      category: catMatch ? catMatch[1].trim() : null,
      status: isDecided ? 'finished' : time ? 'upcoming' : 'upcoming',
    }
  }
  return null
}

// ── bjjcompsystem "tournament day" page (all mats of one day) ─────────
// e.g. https://www.bjjcompsystem.com/tournaments/3033/tournament_days/5400
// Different markup from the category page, and paginated: 4 mats per page
// (?page=1..N). Instead of scanning every page, we read the competitor list
// the page embeds (search form) and ask the per-athlete endpoint
// /tournament_days/by_competitor?competitor_id=ID, which lists that athlete's
// fights across the whole tournament with mat, fight number and time.
const BJJ_MATS_PER_PAGE = 4

function parseBjjDayUrl(url) {
  const m = (url || '').match(/^(https?:\/\/[^/]*bjjcompsystem\.com\/tournaments\/\d+)\/tournament_days\/(\d+)/)
  return m ? { base: m[1], dayUrl: `${m[1]}/tournament_days/${m[2]}` } : null
}

function stripTags(str) {
  return decodeHtmlEntities((str || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function normalizeName(str) {
  return (str || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
}

// "11:54 AM" → "11:54" (24h)
function to24h(h, m, period) {
  let hh = parseInt(h, 10)
  const p = (period || '').toUpperCase()
  if (p === 'PM' && hh !== 12) hh += 12
  if (p === 'AM' && hh === 12) hh = 0
  return `${String(hh).padStart(2, '0')}:${m}`
}

// Competitor list [{ id, name }] from the day page's "by competitor" search form.
export function parseBjjCompetitors(html) {
  const form = html.match(/tournament-day__competitor-filter[\s\S]*?data-react-props="([^"]*)"/)
  if (!form) return []
  try {
    const props = JSON.parse(decodeHtmlEntities(form[1]))
    const list = typeof props.competitors === 'string' ? JSON.parse(props.competitors) : props.competitors
    return (list || []).filter((c) => c && c.id && c.name).map((c) => ({ id: c.id, name: c.name }))
  } catch {
    return []
  }
}

// Competitors whose name contains every word the user typed. Exact name wins.
export function matchBjjCompetitors(competitors, fighterName) {
  const target = normalizeName(fighterName)
  if (!target) return []
  const exact = competitors.filter((c) => normalizeName(c.name) === target)
  if (exact.length) return exact
  const tokens = target.split(' ')
  return competitors.filter((c) => {
    const words = normalizeName(c.name).split(' ')
    return tokens.every((t) => words.includes(t))
  })
}

// Map a bjjcompsystem match <li> class / card markup to our status vocabulary.
// Only "match--created" (pending) has been observed; others are matched loosely.
function bjjStatus(liClass, block) {
  const c = (liClass || '').toLowerCase()
  if (/run|progress|start|fighting|live/.test(c)) return 'live'
  if (/finish|done|end|decid|complete|result/.test(c)) return 'finished'
  if (/competitor--(loser|winner)/.test(block)) return 'finished'
  return 'upcoming'
}

const MONTH_SORT = (md) => {
  const m = (md || '').match(/(\d{1,2})\/(\d{1,2})/)
  return m ? parseInt(m[1], 10) * 100 + parseInt(m[2], 10) : 0
}

// All fights of one athlete from the by_competitor page.
export function parseBjjCompetitorMatches(html, fighterName) {
  // The page renders the list twice (mobile + desktop); keep the first copy.
  const startIdx = html.indexOf('tournament-day__matches')
  if (startIdx < 0) return []
  const nextCopy = html.indexOf('tournament-day__matches', startIdx + 1)
  const section = html.slice(startIdx, nextCopy > 0 ? nextCopy : html.length)
  const self = normalizeName(fighterName)

  const items = section.split(/<li class='(match[^']*)'>/)
  const fights = []
  for (let i = 1; i < items.length; i += 2) {
    const liClass = items[i]
    const block = items[i + 1] || ''
    const when = block.match(/search-match-header__when'>([\s\S]*?)<\/span>/)
    const where = block.match(/search-match-header__where'>([\s\S]*?)<\/span>/)
    const whenText = when ? stripTags(when[1]) : ''
    const whereText = where ? stripTags(where[1]) : ''
    const t = whenText.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i)
    const day = (whenText.match(/^(.*?)\s+at\b/i) || [])[1] || null
    const mat = (whereText.match(/Mat\s+(\d+)/i) || [])[1] || null
    const fight = (whereText.match(/Fight\s+(\d+)/i) || [])[1] || null
    const phase = (whereText.match(/Fight\s+\d+\s*-\s*(.+)$/i) || [])[1]?.trim() || null
    const catM = block.match(/tournament-day__category-name'>[\s\S]*?<a[^>]*>([^<]+)<\/a>/)
    const category = catM ? decodeHtmlEntities(catM[1].trim()) : null

    const names = [...block.matchAll(/match-card__competitor-name'>([^<]+)</g)].map((m) => decodeHtmlEntities(m[1].trim()))
    const wheres = [...block.matchAll(/match-card__child-where'>([^<]+)</g)].map((m) => decodeHtmlEntities(m[1].trim())).filter((w) => w && w !== '-')
    const opponent = names.find((n) => normalizeName(n) !== self && !normalizeName(n).includes(self)) || wheres[0] || null

    const time = t ? to24h(t[1], t[2], t[3]) : null
    fights.push({
      time,
      day,
      mat,
      fight,
      opponent,
      category: [category, phase].filter(Boolean).join(' · ') || null,
      status: bjjStatus(liClass, block),
      _sort: MONTH_SORT(day) * 10000 + (time ? parseInt(time.replace(':', ''), 10) : 9999),
    })
  }
  return fights
}

// Pick the fight to show: live > first pending (by date/time) > last one.
export function pickBjjFight(fights) {
  if (!fights.length) return null
  const sorted = [...fights].sort((a, b) => a._sort - b._sort)
  const live = sorted.find((f) => f.status === 'live')
  const next = live || sorted.find((f) => f.status !== 'finished') || { ...sorted[sorted.length - 1], status: 'finished' }
  const { _sort, ...rest } = next // eslint-disable-line no-unused-vars
  return { ...rest, fights: [] }
}

// Fight-by-coordinates on a day page: the column headed "Mat N", then "FIGHT N".
export function parseBjjDayFight(html, mat, fightNum) {
  const headers = [...html.matchAll(/grid-column__header'>\s*Mat\s+(\d+)\s*</g)].map((m) => ({ pos: m.index, mat: m[1] }))
  const col = headers.find((h) => h.mat === String(mat))
  if (!col) return null
  const nextCol = headers.find((h) => h.pos > col.pos)
  const column = html.slice(col.pos, nextCol ? nextCol.pos : html.length)

  const cards = column.split(/<div class='match-header'>/).slice(1)
  for (const card of cards) {
    const f = card.match(/match-header__fight'>\s*FIGHT\s+(\d+)/i)
    if (!f || f[1] !== String(fightNum)) continue
    const t = card.match(/match-header__when'>\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i)
    const cat = card.match(/match-header__category-name'>([^<]+)</)
    const phase = card.match(/match-header__phase'>\(?([^<)]+)\)?</)
    const names = [...card.matchAll(/match-card__competitor-name'>([^<]+)</g)]
      .map((m) => decodeHtmlEntities(m[1].trim()))
      .filter((n, i, arr) => arr.indexOf(n) === i)
    const statusM = card.match(/match-header__fight-status([^']*)'/)
    return {
      time: t ? to24h(t[1], t[2], t[3]) : null,
      mat: String(mat),
      fight: String(fightNum),
      fighters: names,
      category: [cat ? decodeHtmlEntities(cat[1].trim()) : null, phase ? phase[1].trim() : null].filter(Boolean).join(' · ') || null,
      status: bjjStatus(statusM ? statusM[1] : '', card),
    }
  }
  return null
}

async function scrapeBjjDayFighter(fighter, competitors, base) {
  const matches = matchBjjCompetitors(competitors, fighter.name)
  if (!matches.length) return null
  const all = []
  for (const c of matches.slice(0, 3)) {
    const html = await fetchPageText(`${base}/tournament_days/by_competitor?competitor_id=${c.id}`)
    all.push(...parseBjjCompetitorMatches(html, c.name))
  }
  return pickBjjFight(all)
}

export async function scrapeAllFighters(fighters) {
  // Pre-fetch smoothcomp JSON API data once per unique event (bypasses Cloudflare)
  const smoothcompFighters = fighters.filter(f => {
    const url = f.matchlistUrl || f.bracketUrl || ''
    return isSmoothcompApiUrl(url)
  })
  const eventBaseUrls = [...new Set(
    smoothcompFighters
      .map(f => extractSmooothcompEventBase(f.matchlistUrl || f.bracketUrl || ''))
      .filter(Boolean)
  )]
  const eventCache = {}
  await Promise.all(eventBaseUrls.map(async (baseUrl) => {
    try {
      eventCache[baseUrl] = await fetchSmooothcompEventData(baseUrl)
    } catch {
      eventCache[baseUrl] = null
    }
  }))

  // bjjcompsystem day pages: fetch the competitor list once per day URL
  const bjjDayCache = {}
  const getBjjCompetitors = (dayUrl) => {
    if (!bjjDayCache[dayUrl]) {
      bjjDayCache[dayUrl] = fetchPageText(dayUrl).then(parseBjjCompetitors)
    }
    return bjjDayCache[dayUrl]
  }

  const results = await Promise.all(fighters.map(async (fighter) => {
    try {
      const url = fighter.matchlistUrl || fighter.bracketUrl || ''
      const bjjDay = parseBjjDayUrl(url)

      // ── Fight-by-coordinates mode ──────────────────────
      if (fighter.trackMode === 'fight') {
        if (bjjDay) {
          const page = Math.max(1, Math.ceil(parseInt(fighter.mat, 10) / BJJ_MATS_PER_PAGE) || 1)
          const html = await fetchPageText(`${bjjDay.dayUrl}?page=${page}`)
          const data = parseBjjDayFight(html, fighter.mat, fighter.fightNum)
          if (data) return { id: fighter.id, data: { ...data, trackMode: 'fight' }, error: null }
          return { id: fighter.id, data: { trackMode: 'fight', mat: fighter.mat, fight: fighter.fightNum, fighters: [], status: 'notfound' }, error: null }
        }
        if (url.includes('bjjcompsystem.com')) {
          const html = await fetchPageText(url)
          const data = parseBjjFightByCoords(html, fighter.mat, fighter.fightNum)
          if (data) return { id: fighter.id, data: { ...data, trackMode: 'fight' }, error: null }
          return { id: fighter.id, data: { trackMode: 'fight', mat: fighter.mat, fight: fighter.fightNum, fighters: [], status: 'notfound' }, error: null }
        }
        if (isSmoothcompApiUrl(url)) {
          const baseUrl = extractSmooothcompEventBase(url)
          const matData = baseUrl ? eventCache[baseUrl] : null
          if (!matData) throw new Error('No se pudo obtener datos del evento')
          const data = findFightByCoordInSmooothcompData(matData, fighter.mat, fighter.fightNum)
          if (data) return { id: fighter.id, data: { ...data, trackMode: 'fight' }, error: null }
          return { id: fighter.id, data: { trackMode: 'fight', mat: fighter.mat, fight: fighter.fightNum, fighters: [], status: 'notfound' }, error: null }
        }
        // AJP / other HTML
        const html = await fetchPageText(url)
        const data = parseFightByCoords(html, fighter.mat, fighter.fightNum)
        if (data) return { id: fighter.id, data: { ...data, trackMode: 'fight' }, error: null }
        return { id: fighter.id, data: { trackMode: 'fight', mat: fighter.mat, fight: fighter.fightNum, fighters: [], status: 'notfound' }, error: null }
      }

      // ── IBJJF (bjjcompsystem) — day page (all mats) ───
      if (bjjDay) {
        const competitors = await getBjjCompetitors(bjjDay.dayUrl)
        const data = await scrapeBjjDayFighter(fighter, competitors, bjjDay.base)
        if (data && (data.time || data.mat)) return { id: fighter.id, data: { ...data, athlete: fighter.name }, error: null }
        return { id: fighter.id, data: { athlete: fighter.name, status: 'notfound', fights: [] }, error: null }
      }

      // ── IBJJF (bjjcompsystem) — category page ─────────
      if (url.includes('bjjcompsystem.com')) {
        const html = await fetchPageText(url)
        const data = parseBjjCompSystem(html, fighter.name)
        if (data && (data.time || data.mat)) return { id: fighter.id, data: { ...data, athlete: fighter.name }, error: null }
        return { id: fighter.id, data: { athlete: fighter.name, status: 'notfound', fights: [] }, error: null }
      }

      // ── Smoothcomp / AJP — JSON API (no Cloudflare) ───
      if (isSmoothcompApiUrl(url)) {
        const baseUrl = extractSmooothcompEventBase(url)
        const renderResults = baseUrl ? eventCache[baseUrl] : null
        if (!renderResults) throw new Error('No se pudo obtener datos del evento')
        const data = findFighterInSmooothcompData(renderResults, fighter.name, fighter.discipline, fighter.division)
        if (data) return { id: fighter.id, data: { ...data, athlete: fighter.name }, error: null }
        return { id: fighter.id, data: { athlete: fighter.name, status: 'notfound', fights: [] }, error: null }
      }

      // ── AJP / other (HTML matchlist) ──────────────────
      const matchlistUrl = deriveMatchlistUrl(fighter)
      if (!matchlistUrl) throw new Error('No matchlist URL configured')
      const text = await fetchPageText(matchlistUrl)
      const data = parseMatchlistHtml(text, fighter.name, fighter.discipline, fighter.division)
      if (data && (data.time || data.mat)) return { id: fighter.id, data: { ...data, athlete: fighter.name, status: data.status || 'upcoming', fights: [] }, error: null }
      return { id: fighter.id, data: { athlete: fighter.name, status: 'notfound', fights: [] }, error: null }
    } catch (err) {
      return { id: fighter.id, data: null, error: err.message || 'Error fetching data' }
    }
  }))
  return results
}

// ── Smoothcomp event index (for the event browser) ─────────
// The public "upcoming events" page embeds the full worldwide list inline as
// `var events = [...]` (≈1600 events, all countries — the "near me" ordering is
// only visual). We fetch the raw HTML through the proxy, which serves this URL
// via a direct fetch (see api/fetch.js `isDirectFetchable`) so the inline
// <script> survives — no Jina, no Cloudflare challenge. Each entry already
// carries the event title, its URL (with the correct white-label subdomain) and
// country/city/date, so the UI can create an event in one click.
const SMOOTHCOMP_EVENTS_URL = 'https://smoothcomp.com/en/events/upcoming'

// AJP (ajptour.com) is a white-label Smoothcomp instance whose events are NOT in
// Smoothcomp's public index. Its federation page renders every event as a
// <div class="… eventItem" data-…> block (data-name/date/url/country) — plain
// SSR HTML, so it goes through the proxy's direct-fetch path (see api/fetch.js).
const AJP_EVENTS_URL = 'https://ajptour.com/en/federation/1/events'

// The event browser is scoped to Europe + USA. ISO alpha-2 codes of every
// European country (incl. UK and transcontinental ones that count as Europe)
// plus US. Both the Smoothcomp and AJP feeds are filtered against this.
const ALLOWED_COUNTRIES = new Set([
  'US', // USA
  'AD', 'AL', 'AT', 'BA', 'BE', 'BG', 'BY', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE',
  'ES', 'FI', 'FO', 'FR', 'GB', 'GE', 'GI', 'GR', 'HR', 'HU', 'IE', 'IS', 'IT',
  'LI', 'LT', 'LU', 'LV', 'MC', 'MD', 'ME', 'MK', 'MT', 'NL', 'NO', 'PL', 'PT',
  'RO', 'RS', 'RU', 'SE', 'SI', 'SK', 'SM', 'TR', 'UA', 'VA', 'XK',
])

// Human country name (in Spanish) from an ISO alpha-2 code. Used to unify the
// display across the two feeds, since we now filter by code, not name.
function countryNameFromCode(code) {
  if (!code) return ''
  try { return new Intl.DisplayNames(['es'], { type: 'region' }).of(code.toUpperCase()) || code }
  catch { return code }
}

// Extract the `var events = [ ... ]` JSON array from the page HTML. Scans with
// bracket depth (string-aware) so ] inside event titles doesn't end it early.
function extractEventsArray(html) {
  const marker = html.match(/var\s+events\s*=\s*\[/)
  if (!marker) return null
  const start = marker.index + marker[0].length - 1 // index of the opening '['
  let depth = 0, inStr = false, quote = '', esc = false
  for (let i = start; i < html.length; i++) {
    const ch = html[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === quote) inStr = false
      continue
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue }
    if (ch === '[') depth++
    else if (ch === ']') { depth--; if (depth === 0) return html.slice(start, i + 1) }
  }
  return null
}

// Fetch and normalize the list of upcoming Smoothcomp events. Returns [] on
// error so the UI can fall back to manual URL entry.
export async function fetchSmoothcompEvents() {
  const proxyUrl = PROXY_BASE + encodeURIComponent(SMOOTHCOMP_EVENTS_URL)
  const res = await fetchWithTimeout(proxyUrl, {}, 20000)
  if (!res.ok) throw new Error(`No se pudo cargar la lista de eventos (${res.status})`)
  const html = await res.text()
  const raw = extractEventsArray(html)
  if (!raw) throw new Error('No se pudo leer la lista de eventos de Smoothcomp')
  let arr
  try { arr = JSON.parse(raw) } catch { throw new Error('No se pudo leer la lista de eventos de Smoothcomp') }
  return arr
    .map((e) => ({
      id: e.id,
      title: e.title || '',
      url: e.url || '',
      country: e.location_country || '',
      countryName: countryNameFromCode(e.location_country) || e.location_country_human || '',
      city: e.location_city || '',
      period: e.eventPeriod || '',
      startdate: e.startdate || '',
    }))
    .filter((e) => e.title && e.url && ALLOWED_COUNTRIES.has((e.country || '').toUpperCase()))
    .sort(byStartdate)
}

// Turn AJP's date label into a sortable YYYY-MM-DD. Labels come as "September 18",
// a range "October 17 - 18", or with an explicit leading year "2027 September 11".
// When no year is given the page lists upcoming events, so assume the current
// year and roll to next year when the month has already passed. '' if unparsable.
const AJP_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
function ajpDateToSortKey(dateStr) {
  const str = (dateStr || '').trim()
  const m = str.match(/([a-z]+)\s+(\d{1,2})/i)
  if (!m) return ''
  const month = AJP_MONTHS.indexOf(m[1].toLowerCase())
  if (month < 0) return ''
  const day = parseInt(m[2], 10)
  const explicitYear = str.match(/^(\d{4})\b/)
  const now = new Date()
  let year = explicitYear ? parseInt(explicitYear[1], 10) : now.getFullYear()
  if (!explicitYear && month < now.getMonth()) year += 1
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

// Chronological comparator: real dates ascending, undated events pushed last.
function byStartdate(a, b) {
  const sa = a.startdate || '~' // '~' > any digit, so blanks sort to the end
  const sb = b.startdate || '~'
  return sa.localeCompare(sb)
}

// Fetch and normalize AJP's upcoming events into the same shape as
// fetchSmoothcompEvents (so both feeds merge into one list). Scoped to
// Europe + USA. Returns [] on error so the browser still shows Smoothcomp.
export async function fetchAjpEvents() {
  // AJP sits behind Cloudflare's JS challenge, so the proxy must fetch it via
  // Jina in HTML mode (format=html) — a direct datacenter fetch gets blocked.
  const proxyUrl = PROXY_BASE + encodeURIComponent(AJP_EVENTS_URL) + '&format=html'
  const res = await fetchWithTimeout(proxyUrl, {}, 30000)
  if (!res.ok) throw new Error(`No se pudo cargar la lista de eventos de AJP (${res.status})`)
  const html = await res.text()
  const events = []
  const seen = new Set()
  // Each event is a div carrying its data-* attributes (attribute order varies).
  const blockRe = /class="[^"]*eventItem[^"]*"[\s\S]*?data-country="[^"]*"/g
  let m
  while ((m = blockRe.exec(html)) !== null) {
    const block = m[0]
    const attr = (name) => {
      const a = block.match(new RegExp(`data-${name}="([^"]*)"`))
      return a ? a[1] : ''
    }
    const url = attr('url')
    const country = attr('country').toUpperCase()
    if (!url || seen.has(url)) continue
    if (!ALLOWED_COUNTRIES.has(country)) continue
    seen.add(url)
    const period = decodeHtmlEntities(attr('date'))
    events.push({
      id: `ajp-${attr('id') || url}`,
      title: decodeHtmlEntities(attr('name')),
      url,
      country,
      countryName: countryNameFromCode(country),
      city: '',
      period,
      startdate: ajpDateToSortKey(period),
    })
  }
  return events.filter((e) => e.title && e.url)
}

// Merge the Smoothcomp and AJP feeds into one Europe+USA event list for the
// browser. Uses allSettled so a failure of one feed doesn't sink the other.
export async function fetchAllEvents() {
  const [sc, ajp] = await Promise.allSettled([fetchSmoothcompEvents(), fetchAjpEvents()])
  const scList = sc.status === 'fulfilled' ? sc.value : []
  const ajpList = ajp.status === 'fulfilled' ? ajp.value : []
  if (sc.status === 'rejected' && ajp.status === 'rejected') {
    throw new Error('No se pudo cargar la lista de eventos')
  }
  const byUrl = new Map()
  for (const e of [...scList, ...ajpList]) {
    const key = e.url.replace(/\/+$/, '')
    if (!byUrl.has(key)) byUrl.set(key, e)
  }
  return [...byUrl.values()].sort(byStartdate)
}

// ── Event-wide match list (for the Academias tab) ──────────
// Fetches every match of an event and returns them normalized, keeping each
// seat's club so the UI can filter by academy. Works on any Smoothcomp-based
// platform that exposes the /schedule/new JSON API and CORS — Smoothcomp itself
// and AJP (ajptour.com, a white-label Smoothcomp instance). IBJJF
// (bjjcompsystem) does not expose club data, so it returns { supported: false }.
export async function scrapeEventMatches(eventUrl) {
  const url = eventUrl || ''
  if (url.includes('bjjcompsystem.com')) return { supported: false, matches: [] }
  const baseUrl = extractSmooothcompEventBase(url)
  if (!baseUrl) return { supported: false, matches: [] }

  const matData = await fetchSmooothcompEventData(baseUrl)

  const matches = []
  for (const { mat, matches: matMatches } of matData) {
    for (const match of matMatches) {
      const seats = (match.seats || [])
        .filter((s) => s && s.name)
        .map((s) => ({ name: s.name, club: s.club || null, country: s.country || null }))
      matches.push({
        id: match.id,
        mat: mat.name || null,
        fight: match.mat_match_nr || String(match.match_nr),
        category: match.group || null,
        time: fmtTime(match.estimated_start),
        _start: match.estimated_start ? new Date(match.estimated_start).getTime() : null,
        status: stateToStatus(match.state || 'seeded'),
        seats,
      })
    }
  }
  return { supported: true, matches }
}

// ── Divisions of one athlete (for the "Agregar luchador" picker) ──────────
// Lists every bracket (Smoothcomp `group`) the athlete appears in, so the user
// can follow each one separately — e.g. Unity League NoGi vs. regular No-Gi.
// Returns null when the event is not Smoothcomp-based (no JSON API to ask).
// Each entry: { division, label, matches, next: { time, mat, fight } | null }.
export async function findFighterDivisions(eventUrl, fighterName) {
  const nameLower = (fighterName || '').trim().toLowerCase()
  if (!nameLower || !isSmoothcompApiUrl(eventUrl)) return null
  const { supported, matches } = await scrapeEventMatches(eventUrl)
  if (!supported) return null

  const byDivision = new Map()
  for (const m of matches) {
    if (!m.category) continue
    if (!m.seats.some((s) => s.name.toLowerCase().includes(nameLower))) continue
    const key = divisionLabel(m.category)
    if (!byDivision.has(key)) byDivision.set(key, { division: m.category, label: key, matches: [] })
    byDivision.get(key).matches.push(m)
  }

  return [...byDivision.values()]
    .map(({ division, label, matches: ms }) => {
      const pending = ms
        .filter((m) => m.status !== 'finished')
        .sort((a, b) => (a._start ?? Infinity) - (b._start ?? Infinity))
      const n = pending[0]
      return { division, label, matches: ms.length, next: n ? { time: n.time, mat: n.mat, fight: n.fight } : null }
    })
    .sort((a, b) => a.label.localeCompare(b.label))
}
