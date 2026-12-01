/* Stream-copy a time range out of an MP4/MOV without re-encoding.
   Reads only the file's index (moov) and the byte ranges of the frames it needs.
   Requires MP4Box (mp4box.js) and Mp4Muxer (mp4-muxer) to be loaded. */
(function (root) {
  async function topBoxes(file) {
    const boxes = []; let pos = 0;
    while (pos < file.size) {
      const h = new DataView(await file.slice(pos, Math.min(pos + 16, file.size)).arrayBuffer());
      if (h.byteLength < 8) break;
      let size = h.getUint32(0);
      const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
      if (size === 1) size = Number(h.getBigUint64(8)); else if (size === 0) size = file.size - pos;
      if (size < 8) break;
      boxes.push({ type, pos, size }); pos += size;
    }
    return boxes;
  }
  async function index(file) {
    const boxes = await topBoxes(file);
    const mp = MP4Box.createFile(); let info = null; mp.onReady = i => { info = i };
    for (const bx of boxes) {
      const len = bx.type === 'mdat' ? Math.min(16, bx.size) : bx.size;
      if (len > 80 * 1048576) throw new Error('index too large');
      const buf = await file.slice(bx.pos, bx.pos + len).arrayBuffer(); buf.fileStart = bx.pos; mp.appendBuffer(buf);
    }
    mp.flush();
    if (!info || !info.videoTracks.length) throw new Error('no video track');
    return { mp, info };
  }
  function desc(mp, id, kind) {
    const e = mp.getTrackById(id).mdia.minf.stbl.stsd.entries[0];
    if (kind === 'v') {
      const box = e.avcC || e.hvcC; if (!box) return undefined;
      const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(ds); return new Uint8Array(ds.buffer, 8);
    }
    try { const d = (e.esds || (e.wave && e.wave.esds)).esd.descs[0].descs[0].data; if (d && d.length >= 2) return d } catch (err) { }
    return asc(e.samplerate || 48000, e.channel_count || 2);
  }
  function asc(rate, ch) {  /* AAC-LC AudioSpecificConfig */
    const tbl = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    let fi = tbl.indexOf(Math.round(rate)); if (fi < 0) fi = 3;
    return new Uint8Array([(2 << 3) | (fi >> 1), ((fi & 1) << 7) | ((ch & 15) << 3)]);
  }
  function rotation(m) {
    if (!m) return 0;
    const a = Math.round(Math.atan2(m[1], m[0]) * 180 / Math.PI);
    return ((a % 360) + 360) % 360 === 90 ? 90 : ((a % 360) + 360) % 360 === 180 ? 180 : ((a % 360) + 360) % 360 === 270 ? 270 : 0;
  }
  async function readSamples(file, list) {
    // group contiguous byte ranges into larger reads
    const out = new Array(list.length); let i = 0;
    while (i < list.length) {
      let j = i, end = list[i].offset + list[i].size;
      while (j + 1 < list.length && list[j + 1].offset === end && end - list[i].offset < 8 * 1048576) { j++; end += list[j].size }
      const buf = new Uint8Array(await file.slice(list[i].offset, end).arrayBuffer());
      for (let k = i; k <= j; k++) { const o = list[k].offset - list[i].offset; out[k] = buf.subarray(o, o + list[k].size) }
      i = j + 1;
    }
    return out;
  }
  function vcodecOf(c) { return /^(hvc1|hev1)/.test(c) ? 'hevc' : /^(avc1|avc3)/.test(c) ? 'avc' : null }
  // audio only: the stereo AAC track's samples between a and b, as a small .m4a (start = time of its first sample)
  async function audio(file, a, b) {
    const { mp, info } = await index(file);
    const at = info.audioTracks.find(t => /^mp4a/.test(t.codec));
    if (!at) return null;
    const as = mp.getTrackById(at.id).samples || []; if (!as.length) return null;
    const ts = as[0].timescale, sel = as.filter(s => s.cts / ts >= a - 0.05 && s.cts / ts < b);
    if (!sel.length) return null;
    const start = sel[0].cts / ts, dat = await readSamples(file, sel);
    const m = new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), fastStart: 'in-memory', firstTimestampBehavior: 'offset',
      audio: { codec: 'aac', numberOfChannels: at.audio.channel_count, sampleRate: at.audio.sample_rate } });
    const ad = desc(mp, at.id, 'a');
    sel.forEach((s, k) => m.addAudioChunkRaw(dat[k], 'key', (s.cts / ts - start) * 1e6, s.duration / ts * 1e6, k ? undefined : { decoderConfig: { codec: at.codec, sampleRate: at.audio.sample_rate, numberOfChannels: at.audio.channel_count, description: ad } }));
    m.finalize();
    return { blob: new Blob([m.target.buffer], { type: 'audio/mp4' }), start };
  }
  async function mux(parts, meta) {
    const { vt, at, vd, ad, rot } = meta;
    const m = new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), fastStart: 'in-memory', firstTimestampBehavior: 'cross-track-offset',
      video: { codec: vcodecOf(vt.codec), width: vt.video.width, height: vt.video.height, rotation: rot },
      audio: at ? { codec: 'aac', numberOfChannels: at.audio.channel_count, sampleRate: at.audio.sample_rate } : undefined });
    let first = true;
    for (const s of parts.v) {
      m.addVideoChunkRaw(s.data, s.sync ? 'key' : 'delta', s.t, s.d, first ? { decoderConfig: { codec: vt.codec, codedWidth: vt.video.width, codedHeight: vt.video.height, description: vd } } : undefined, s.off);
      first = false;
    }
    first = true;
    for (const s of parts.a || []) {
      m.addAudioChunkRaw(s.data, 'key', s.t, s.d, first ? { decoderConfig: { codec: at.codec, sampleRate: at.audio.sample_rate, numberOfChannels: at.audio.channel_count, description: ad } } : undefined);
      first = false;
    }
    m.finalize();
    return new Blob([m.target.buffer], { type: 'video/mp4' });
  }
  /* cut [a,b] seconds; returns {parts:[{blob,t}], start, dur}. start = presentation time (s) of the first frame kept */
  async function cut(file, a, b, maxBytes) {
    const { mp, info } = await index(file);
    const vt = info.videoTracks[0], at = info.audioTracks.find(t => /^mp4a/.test(t.codec));
    if (!vcodecOf(vt.codec)) throw new Error('codec ' + vt.codec);
    const vs = mp.getTrackById(vt.id).samples; if (!vs || !vs.length) throw new Error('no samples');
    const ts = vs[0].timescale, pt = s => s.cts / ts;
    let i0 = 0; for (let i = 0; i < vs.length; i++) { if (vs[i].is_sync && pt(vs[i]) <= a + 1e-6) i0 = i; if (pt(vs[i]) > a) break }
    let i1 = vs.length; for (let i = i0 + 1; i < vs.length; i++) { if (vs[i].is_sync && pt(vs[i]) >= b) { i1 = i; break } }
    const vsel = vs.slice(i0, i1);
    const base = Math.min(...vsel.map(pt));
    const end = Math.max(...vsel.map(s => (s.cts + s.duration) / ts));
    let asel = [];
    if (at) { const as = mp.getTrackById(at.id).samples || []; const ats = as.length ? as[0].timescale : 1; asel = as.filter(s => s.cts / ats >= base - 1e-3 && s.cts / ats < end).map(s => ({ ...s, ats })) }
    const abase = asel.length ? Math.min(...asel.map(s => s.cts / s.ats)) : base;
    const base0 = base; 
    const meta = { vt, at: asel.length ? at : null, vd: desc(mp, vt.id, 'v'), ad: at ? desc(mp, at.id, 'a') : undefined, rot: rotation(vt.matrix) };
    // split at keyframes so each stored file stays under maxBytes
    const gops = []; let g = null;
    vsel.forEach((s, k) => { if (s.is_sync || !g) { g = { v: [], bytes: 0 }; gops.push(g) } g.v.push(s); g.bytes += s.size });
    const groups = []; let cur = null;
    for (const gp of gops) {
      const t0 = Math.min(...gp.v.map(pt));
      if (!cur || cur.bytes + gp.bytes > maxBytes * 0.9) { cur = { v: [], bytes: 0, t0 }; groups.push(cur) }
      cur.v.push(...gp.v); cur.bytes += gp.bytes;
    }
    const out = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const gr = groups[gi], gEnd = gi + 1 < groups.length ? groups[gi + 1].t0 : end + 1;
      const vdat = await readSamples(file, gr.v);
      const v = gr.v.map((s, k) => ({ data: vdat[k], sync: s.is_sync, t: (s.cts / ts - base) * 1e6, d: s.duration / ts * 1e6, off: (s.cts - s.dts) / ts * 1e6 }));
      const al = asel.filter(s => s.cts / s.ats >= gr.t0 - 1e-3 && s.cts / s.ats < gEnd - 1e-3);
      const adat = al.length ? await readSamples(file, al) : [];
      const aa = al.map((s, k) => ({ data: adat[k], t: Math.max(0, (s.cts / s.ats - base)) * 1e6, d: s.duration / s.ats * 1e6 }));
      const blob = await mux({ v, a: aa }, meta);
      if (blob.size > maxBytes) throw new Error('part too large');
      out.push({ blob, t: gr.t0 - base });
    }
    return { parts: out, start: base, dur: end - base };
  }
  /* join stored parts back into one playable file */
  async function join(blobs, offsets) {
    if (blobs.length === 1) return blobs[0];
    let meta = null; const V = [], A = [];
    for (let p = 0; p < blobs.length; p++) {
      const { mp, info } = await index(blobs[p]);
      const vt = info.videoTracks[0], at = info.audioTracks[0];
      if (!meta) meta = { vt, at, vd: desc(mp, vt.id, 'v'), ad: at ? desc(mp, at.id, 'a') : undefined, rot: rotation(vt.matrix) };
      const vs = mp.getTrackById(vt.id).samples, ts = vs[0].timescale;
      const as0 = at ? mp.getTrackById(at.id).samples : [], ats0 = as0.length ? as0[0].timescale : 1;
      const vdat = await readSamples(blobs[p], vs), base = Math.min(...vs.map(s => s.cts / ts), ...as0.map(s => s.cts / ats0));
      const lastV = V.length ? V[V.length - 1].t - V[V.length - 1].off : -1;
      vs.forEach((s, k) => V.push({ data: vdat[k], sync: s.is_sync, t: (s.cts / ts - base + offsets[p]) * 1e6, d: s.duration / ts * 1e6, off: (s.cts - s.dts) / ts * 1e6 }));
      if (at) {
        const as = mp.getTrackById(at.id).samples, ats = as.length ? as[0].timescale : 1, adat = await readSamples(blobs[p], as);
        as.forEach((s, k) => { const t = (s.cts / ats - base + offsets[p]) * 1e6; if (!A.length || t > A[A.length - 1].t + 1) A.push({ data: adat[k], t: Math.max(0, t), d: s.duration / ats * 1e6 }) });
      }
    }
    return mux({ v: V, a: A }, meta);
  }
  root.VideoCut = { cut, join, index, audio };
})(typeof window !== 'undefined' ? window : globalThis);
