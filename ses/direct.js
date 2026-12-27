// Sunucusuz mod: eşleştirme (nostr) ve aktarma (TURN) sunucusu olmadan bağlantı.
// İki kişi davet / cevap kodunu kendi aralarında (WhatsApp vb.) elden gönderir.
// Dışarıya yalnızca STUN sorulur (kendi dış adresini öğrenmek için).
// Odaya sonradan gelen kişi yalnızca davet edenle kod değişir; diğerleriyle
// bağlantıyı davet eden kişi, açık olan veri kanalı üzerinden kurdurur.
//
// Dönen nesne trystero odasıyla aynı arayüzü sunar (app.js ikisini de aynı kullanır).

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }]
const GATHER_MS = 4000
const CONNECT_MS = 30000
const REFRESH_MS = 8000
const WAIT_MS = 15 * 60 * 1000

const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('')

export class DirectError extends Error {
  constructor(code) { super(code); this.code = code }
}

// ---------- Kod: "KT1D:<deflate+base64>." (davet) / "KT1C:<...>." (cevap) ----------
const pipe = async (bytes, stream) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer())

async function encode(kind, obj) {
  const z = await pipe(new TextEncoder().encode(JSON.stringify(obj)), new CompressionStream('deflate-raw'))
  let s = ''
  for (const b of z) s += String.fromCharCode(b)
  return `KT1${kind}:${btoa(s).replace(/=+$/, '')}.`
}

async function decode(kind, text) {
  const m = String(text).replace(/\s+/g, '').match(/KT1([DC]):([A-Za-z0-9+/]+)\./)
  if (!m) throw new DirectError('bad-code')
  if (m[1] !== kind) throw new DirectError(m[1] === 'D' ? 'is-invite' : 'is-answer')
  let o
  try {
    const z = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))
    o = JSON.parse(new TextDecoder().decode(await pipe(z, new DecompressionStream('deflate-raw'))))
  } catch { throw new DirectError('bad-code') }
  if (!o || typeof o.id !== 'string' || typeof o.k !== 'string' || typeof o.sdp !== 'string') throw new DirectError('bad-code')
  return o
}

export function createDirectRoom(stream) {
  const selfId = newId()
  const links = new Map() // peerId -> link (bağlanmış ya da bağlanmakta)
  const actions = new Map()
  const pings = new Map()
  const on = { join: () => {}, leave: () => {}, stream: () => {}, error: () => {} }
  let pending = null // cevabı beklenen davet
  let closed = false

  function makeLink() {
    const pc = new RTCPeerConnection({ iceServers: STUN, bundlePolicy: 'max-bundle' })
    const link = { id: null, pc, dc: pc.createDataChannel('kt', { negotiated: true, id: 0 }), open: false, stream: null, timers: [] }
    link.dc.onopen = () => {
      if (closed || !link.id || links.get(link.id) !== link) return
      link.open = true
      stopTimers(link)
      on.join({ peerId: link.id })
      if (link.stream) on.stream(link.stream, { peerId: link.id })
      // Yeni geleni odadaki diğerleriyle tanıştır
      if (link.invited) sendTo(link, { t: 'peers', ids: [...links.values()].filter(l => l.open && l !== link).map(l => l.id) })
    }
    link.dc.onclose = () => drop(link)
    link.dc.onmessage = e => {
      let m
      try { m = JSON.parse(e.data) } catch { return }
      if (m && typeof m === 'object') onMessage(link, m)
    }
    pc.ontrack = e => {
      link.stream = e.streams[0] || new MediaStream([e.track])
      if (link.open) on.stream(link.stream, { peerId: link.id })
    }
    pc.onconnectionstatechange = () => {
      // Bağlanmadan önceki 'failed' kalıcı sayılmaz: karşı taraf kodu henüz yapıştırmamış olabilir
      if (link.open && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) drop(link)
    }
    return link
  }

  const stopTimers = link => { link.timers.forEach(clearInterval); link.timers = [] }

  function drop(link) {
    stopTimers(link)
    const was = link.open
    link.open = false
    link.dc.onclose = null
    try { link.pc.close() } catch {}
    if (link.id && links.get(link.id) === link) links.delete(link.id)
    if (was && !closed) on.leave({ peerId: link.id })
  }

  function sendTo(link, msg) {
    if (link && link.dc.readyState === 'open') { try { link.dc.send(JSON.stringify(msg)) } catch {} }
  }

  const addMic = pc => {
    for (const t of stream.getAudioTracks()) pc.addTrack(t, stream)
    // Kod kısa kalsın: yalnızca Opus
    const opus = RTCRtpReceiver.getCapabilities('audio').codecs.filter(c => /opus/i.test(c.mimeType))
    for (const tr of pc.getTransceivers()) { try { opus.length && tr.setCodecPreferences(opus) } catch {} }
  }

  // Tüm adresler toplanınca (ya da süre dolunca) tek parça SDP
  async function gather(pc, desc) {
    await pc.setLocalDescription(desc)
    if (pc.iceGatheringState !== 'complete') {
      await new Promise(res => {
        const t = setTimeout(res, GATHER_MS)
        pc.addEventListener('icegatheringstatechange', () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); res() }
        })
      })
    }
    return pc.localDescription.sdp
  }

  async function makeOffer(link) {
    addMic(link.pc)
    return gather(link.pc, await link.pc.createOffer())
  }

  async function makeAnswer(link, sdp) {
    await link.pc.setRemoteDescription({ type: 'offer', sdp })
    addMic(link.pc)
    return gather(link.pc, await link.pc.createAnswer())
  }

  // Cevap veren taraf, kodu karşıya elden ulaşana kadar bekler. Bu sırada bağlantı
  // denemeleri zaman aşımına uğrar ve modemdeki geçiş kapanır; adresleri düzenli
  // yeniden ekleyerek denemeyi canlı tutuyoruz.
  function keepTrying(link, sdp) {
    const cands = sdp.split(/\r?\n/).filter(l => l.startsWith('a=candidate:')).map(l => l.slice(2))
    const refresh = () => {
      for (const candidate of cands) link.pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {})
    }
    link.timers.push(setInterval(refresh, REFRESH_MS))
  }

  function failAfter(link, ms, code) {
    link.timers.push(setTimeout(() => {
      if (link.open || closed) return
      drop(link)
      on.error({ code })
    }, ms))
  }

  async function onMessage(link, m) {
    if (m.t === 'a') {
      const fn = actions.get(m.n)
      if (fn) fn(m.d, { peerId: link.id })
    } else if (m.t === 'ping') {
      sendTo(link, { t: 'pong', i: m.i })
    } else if (m.t === 'pong') {
      const f = pings.get(m.i)
      if (f) { pings.delete(m.i); f() }
    } else if (m.t === 'bye') {
      drop(link)
    } else if (m.t === 'peers' && link.host && Array.isArray(m.ids)) {
      link.host = false
      for (const id of m.ids.slice(0, 15)) meetVia(link, id)
    } else if (m.t === 'sig') {
      if (m.to !== selfId) {
        // Aracıyız: gönderenin kimliğini biz yazarız, taklit edilemez
        const dst = links.get(m.to)
        if (dst && dst.open) sendTo(dst, { t: 'sig', to: m.to, from: link.id, k: m.k, sdp: m.sdp })
        return
      }
      if (typeof m.from !== 'string' || typeof m.sdp !== 'string') return
      try {
        if (m.k === 'offer' && !links.has(m.from) && m.from !== selfId) {
          const l = makeLink()
          l.id = m.from
          links.set(l.id, l)
          failAfter(l, CONNECT_MS, 'peer-connect-failed')
          sendTo(link, { t: 'sig', to: l.id, k: 'answer', sdp: await makeAnswer(l, m.sdp) })
        } else if (m.k === 'answer') {
          const l = links.get(m.from)
          if (l && l.via === link && l.pc.signalingState === 'have-local-offer') await l.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp })
        }
      } catch (e) { console.warn('sig', e) }
    }
  }

  async function meetVia(host, id) {
    if (typeof id !== 'string' || id === selfId || links.has(id)) return
    const l = makeLink()
    l.id = id
    l.via = host
    links.set(id, l)
    failAfter(l, CONNECT_MS, 'peer-connect-failed')
    try { sendTo(host, { t: 'sig', to: id, k: 'offer', sdp: await makeOffer(l) }) } catch (e) { console.warn('meet', e); drop(l) }
  }

  return {
    // ---- Kod alışverişi ----
    async createInvite() {
      if (pending) { drop(pending); pending = null }
      const link = makeLink()
      link.key = newId()
      link.invited = true
      pending = link
      const sdp = await makeOffer(link)
      if (pending !== link) throw new DirectError('cancelled')
      return encode('D', { id: selfId, k: link.key, sdp })
    },
    hasInvite: () => !!pending,
    async acceptAnswer(text) {
      const a = await decode('C', text)
      const link = pending
      if (!link || a.k !== link.key) throw new DirectError('other-invite')
      if (links.has(a.id)) throw new DirectError('already')
      try { await link.pc.setRemoteDescription({ type: 'answer', sdp: a.sdp }) } catch { throw new DirectError('bad-code') }
      pending = null
      link.id = a.id
      links.set(link.id, link)
      failAfter(link, CONNECT_MS, 'direct-failed')
    },
    async answerInvite(text) {
      const o = await decode('D', text)
      if (o.id === selfId) throw new DirectError('own-invite')
      const old = links.get(o.id)
      if (old && old.open) throw new DirectError('already')
      if (old) drop(old)
      const link = makeLink()
      link.id = o.id
      link.host = true
      links.set(link.id, link)
      let sdp
      try { sdp = await makeAnswer(link, o.sdp) } catch { drop(link); throw new DirectError('bad-code') }
      keepTrying(link, o.sdp)
      failAfter(link, WAIT_MS, 'answer-expired')
      return encode('C', { id: selfId, k: o.k, sdp })
    },

    // ---- trystero ile ortak arayüz ----
    makeAction(name) {
      return {
        onMessage: fn => actions.set(name, fn),
        send: async (d, opt) => {
          const to = opt && opt.target ? [links.get(opt.target)] : [...links.values()]
          for (const l of to) if (l && l.open) sendTo(l, { t: 'a', n: name, d })
        }
      }
    },
    addStream: async () => {}, // ses, bağlantı kurulurken zaten eklendi
    onPeerJoin: fn => { on.join = fn },
    onPeerLeave: fn => { on.leave = fn },
    onPeerStream: fn => { on.stream = fn },
    onError: fn => { on.error = fn },
    getPeers: () => Object.fromEntries([...links.values()].filter(l => l.open).map(l => [l.id, { connection: l.pc }])),
    ping: id => new Promise((res, rej) => {
      const i = newId(), t0 = performance.now()
      const tm = setTimeout(() => { pings.delete(i); rej(new Error('ping')) }, 5000)
      pings.set(i, () => { clearTimeout(tm); res(performance.now() - t0) })
      sendTo(links.get(id), { t: 'ping', i })
    }),
    async leave() {
      closed = true
      const all = [...links.values()]
      for (const l of all) if (l.open) sendTo(l, { t: 'bye' })
      if (all.some(l => l.open)) await new Promise(r => setTimeout(r, 80))
      all.forEach(drop)
      if (pending) { drop(pending); pending = null }
    }
  }
}
