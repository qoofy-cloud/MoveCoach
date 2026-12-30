// Makes the small (8-bit) Kokoro voice model fast in browsers. A pure function on the bytes of the .onnx file.
//
// The file saves space by storing its weights as 8-bit numbers, and it also calculates with them. Browsers are slow at
// 8-bit convolutions, so every one of them is replaced by a normal one that unpacks its weights first:
//   DynamicQuantizeLinear(x) → ConvInteger → [Add bias] → Cast → Mul(scale)   becomes   Conv(x, unpacked weights, bias)
// The download stays small, the sound stays the same. An .onnx file is a protocol buffer: a list of numbered fields.

const text = new TextDecoder();
const encoder = new TextEncoder();

/** The fields of a protocol buffer message: { id, type, start, end } where start..end is the value, `from` where the field begins. */
function* fields(b, i, end) {
  const varint = () => {
    let v = 0;
    let factor = 1;
    for (;;) {
      const c = b[i++];
      v += (c & 127) * factor;
      if (c < 128) return v;
      factor *= 128;
    }
  };
  while (i < end) {
    const from = i;
    const key = varint();
    const type = key & 7;
    let start = i;
    if (type === 0) varint();
    else if (type === 1) i += 8;
    else if (type === 5) i += 4;
    else if (type === 2) {
      const length = varint();
      start = i;
      i += length;
    } else throw new Error('unexpected model file');
    yield { id: key >> 3, type, from, start, end: i };
  }
}

function varintBytes(n) {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return [...out, n];
}
const field = (id, bytes) => [...varintBytes(id * 8 + 2), ...varintBytes(bytes.length), ...bytes];

/** A node: what goes in, what comes out, which operation, and the attributes copied from another node. */
const nodeBytes = (inputs, output, op, attributes = []) => Uint8Array.from(field(1, [
  ...inputs.flatMap((s) => field(1, encoder.encode(s))), ...field(2, encoder.encode(output)), ...field(3, encoder.encode(output)),
  ...field(4, encoder.encode(op)), ...attributes.flatMap((a) => [...a]),
]));

const TO_FLOAT = Uint8Array.from(field(5, [...field(1, encoder.encode('to')), 3 * 8, 1, ...varintBytes(20 * 8), 2]));
/** (weights - zero) * scale in single steps: graphics chips get the ready-made DequantizeLinear wrong (ONNX Runtime 1.22). */
const unpack = (weights, scale, zero, output) => [
  nodeBytes([weights], `${output}_a`, 'Cast', [TO_FLOAT]),
  nodeBytes([zero], `${output}_b`, 'Cast', [TO_FLOAT]),
  nodeBytes([`${output}_a`, `${output}_b`], `${output}_c`, 'Sub'),
  nodeBytes([`${output}_c`, scale], output, 'Mul'),
];

const FLOAT = 1;
const INT64 = 7;
const INPUTS = { input_ids: [INT64, 1, 'n'], style: [FLOAT, 1, 256], speed: [FLOAT, 1] };
/** Where the model is cut in two: the spoken content, the melody and the loudness over time. */
const PLAN = {
  '/encoder/MatMul_1_output_0': [FLOAT, 1, 512, 'frames'],
  '/encoder/Reshape_output_0': [FLOAT, 1, 'steps'],
  '/encoder/Reshape_1_output_0': [FLOAT, 1, 'steps'],
};
const OUTPUT = { waveform: [FLOAT, 1, 'samples'] };
/** The name, number type and shape of an input or output. */
const valueInfo = (name, [type, ...shape]) => [
  ...field(1, encoder.encode(name)),
  ...field(2, field(1, [8, type, ...field(2, shape.flatMap((d) => field(1, typeof d === 'number' ? [8, ...varintBytes(d)] : field(2, encoder.encode(d)))))])),
];

/**
 * Returns the model in two halves: `plan` decides how the sentence is spoken (small, for the processor), `sound`
 * produces the audio (nearly all of the work, for the graphics chip).
 */
export function prepareModel(b) {
  const GRAPH = 7;
  const top = [...fields(b, 0, b.length)];
  const graph = top.find((f) => f.id === GRAPH);
  const parts = [...fields(b, graph.start, graph.end)];
  const str = (f) => text.decode(b.subarray(f.start, f.end));
  const nodes = parts.filter((p) => p.id === 1).map((p) => {
    const n = { part: p, in: [], out: [], op: '', attributes: [] };
    for (const f of fields(b, p.start, p.end)) {
      if (f.id === 1) n.in.push(str(f));
      else if (f.id === 2) n.out.push(str(f));
      else if (f.id === 4) n.op = str(f);
      else if (f.id === 5) n.attributes.push(b.subarray(f.from, f.end));
    }
    return n;
  });
  const maker = new Map(nodes.flatMap((n) => n.out.map((o) => [o, n])));
  const users = new Map();
  for (const n of nodes) for (const i of n.in) users.set(i, [...(users.get(i) ?? []), n]);
  const next = (n, op) => {
    const u = users.get(n.out[0]) ?? [];
    return u.length === 1 && u[0].op === op ? u[0] : null;
  };
  const other = (n, name) => n.in.find((i) => i !== name);

  const swaps = new Map(); // the last node of a slow group -> its replacement
  for (const conv of nodes) {
    if (conv.op !== 'ConvInteger') continue;
    const [xq, w, , wZero] = conv.in;
    const x = maker.get(xq);
    const add = next(conv, 'Add');
    const cast = next(add ?? conv, 'Cast');
    const mul = cast && next(cast, 'Mul');
    const scales = mul && maker.get(other(mul, cast.out[0]));
    if (x?.op !== 'DynamicQuantizeLinear' || scales?.op !== 'Mul') continue;
    const wScale = other(scales, x.out[1]);
    let bias = null;
    if (add) { // the bias was turned into whole numbers step by step: walk back to the original
      let n = maker.get(other(add, conv.out[0]));
      while (n && n.op !== 'Div') n = maker.get(n.in[0]);
      if (!n) continue;
      bias = n.in[0];
    }
    const plain = `${mul.out[0]}_weights`;
    swaps.set(mul, [
      ...unpack(w, wScale, wZero, plain),
      nodeBytes([x.in[0], plain, ...(bias ? [bias] : [])], mul.out[0], 'Conv', conv.attributes),
    ]);
  }

  const replaced = swaps.size;
  for (const n of nodes) if (n.op === 'DequantizeLinear') swaps.set(n, unpack(...n.in, n.out[0]));

  const inputsOf = (n) => {
    const s = swaps.get(n);
    return s ? s.flatMap((bytes) => {
      const [outer] = fields(bytes, 0, bytes.length);
      return [...fields(bytes, outer.start, outer.end)].filter((f) => f.id === 1).map((f) => text.decode(bytes.subarray(f.start, f.end)));
    }) : n.in;
  };
  const nameOf = (p, id) => str([...fields(b, p.start, p.end)].find((f) => f.id === id));
  const byPart = new Map(nodes.map((n) => [n.part, n]));

  /** The part of the model that turns the inputs named in `given` into the outputs named in `wanted`. */
  const part = (given, wanted) => {
    const needed = new Set();
    const used = new Set();
    const open = Object.keys(wanted);
    while (open.length) {
      const name = open.pop();
      if (used.has(name)) continue;
      used.add(name);
      const n = name in given ? null : maker.get(name);
      if (!n || needed.has(n)) continue;
      needed.add(n);
      open.push(...inputsOf(n));
    }
    const inside = parts.flatMap((p) => {
      if (p.id === 11 || p.id === 12 || p.id === 13) return [];
      if (p.id === 5 && !used.has(nameOf(p, 8))) return []; // weights of the other half
      const n = byPart.get(p);
      if (n && !needed.has(n)) return [];
      return n && swaps.has(n) ? swaps.get(n) : [b.subarray(p.from, p.end)];
    });
    for (const [id, list] of [[11, given], [12, wanted]]) {
      for (const [name, value] of Object.entries(list)) inside.push(Uint8Array.from(field(id, valueInfo(name, value))));
    }
    const size = inside.reduce((sum, p) => sum + p.length, 0);
    const all = top.flatMap((f) => (f === graph ? [Uint8Array.from([...varintBytes(GRAPH * 8 + 2), ...varintBytes(size)]), ...inside] : [b.subarray(f.from, f.end)]));
    const bytes = new Uint8Array(all.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    for (const p of all) {
      bytes.set(p, at);
      at += p.length;
    }
    return bytes;
  };
  return { replaced, plan: part(INPUTS, PLAN), sound: part({ ...PLAN, style: INPUTS.style }, OUTPUT) };
}
