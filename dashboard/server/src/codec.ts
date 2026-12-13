/**
 * Compact binary codec for the browser snapshot: a list of Int32 sections.
 * Smooth series are delta-encoded on fixed-point integers so gzip compresses them well;
 * NaN positions are kept in a parallel flag section.
 */
export class Writer {
  sections: Int32Array[] = [];
  ints(a: ArrayLike<number>) { this.sections.push(Int32Array.from(a)); }
  /** Fixed-point + delta encode; NaN-safe. */
  delta(values: ArrayLike<number>, scale: number) {
    const q = new Int32Array(values.length), nan = new Int32Array(values.length);
    let prev = 0, hasNan = false;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v == null || !Number.isFinite(v)) { nan[i] = 1; hasNan = true; q[i] = 0; continue; }
      const x = Math.round(v * scale);
      if (Math.abs(x) > 2 ** 31 - 1) throw new Error(`value ${v} overflows scale ${scale}`);
      q[i] = x - prev; prev = x;
    }
    this.sections.push(q, hasNan ? nan : new Int32Array(0));
  }
  /** Fixed-point without delta, for noisy values (e.g. intraday range around the close). */
  fixed(values: ArrayLike<number>, scale: number) {
    const q = new Int32Array(values.length), nan = new Int32Array(values.length);
    let hasNan = false;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v == null || !Number.isFinite(v)) { nan[i] = 1; hasNan = true; continue; }
      q[i] = Math.round(v * scale);
    }
    this.sections.push(q, hasNan ? nan : new Int32Array(0));
  }
  bytes(): Uint8Array {
    const n = this.sections.length;
    const total = 4 + 4 * n + this.sections.reduce((s, a) => s + a.byteLength, 0);
    const out = new Int32Array(total / 4);
    out[0] = n;
    let off = 1 + n;
    this.sections.forEach((s, i) => { out[1 + i] = s.length; out.set(s, off); off += s.length; });
    return new Uint8Array(out.buffer);
  }
}

export class Reader {
  private i = 0; private secs: Int32Array[] = [];
  constructor(buf: ArrayBuffer) {
    const all = new Int32Array(buf);
    const n = all[0];
    let off = 1 + n;
    for (let k = 0; k < n; k++) { const len = all[1 + k]; this.secs.push(all.subarray(off, off + len)); off += len; }
  }
  ints(): Int32Array { return this.secs[this.i++]; }
  fixed(scale: number): Float64Array {
    const q = this.secs[this.i++], nan = this.secs[this.i++];
    const out = new Float64Array(q.length);
    for (let k = 0; k < q.length; k++) out[k] = nan.length && nan[k] ? NaN : q[k] / scale;
    return out;
  }
  /** Returns a Float64Array with NaN restored. */
  delta(scale: number): Float64Array {
    const q = this.secs[this.i++], nan = this.secs[this.i++];
    const out = new Float64Array(q.length);
    let acc = 0;
    for (let k = 0; k < q.length; k++) { acc += q[k]; out[k] = nan.length && nan[k] ? NaN : acc / scale; }
    return out;
  }
}
