/**
 * Protobuf wire codec for Feishu / Lark Open Platform WebSocket long-connection frames (`pbbp2.Frame`).
 * Hand-encoded directly from the documented 9-field schema so we carry zero protobuf runtime dependencies.
 */

export const FRAME_CONTROL = 0;
export const FRAME_DATA = 1;

export interface FrameHeader {
  key: string;
  value: string;
}

export interface Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FrameHeader[];
  payloadEncoding: string;
  payloadType: string;
  payload?: Uint8Array;
  logIdNew: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function headerValue(frame: Frame, key: string): string {
  for (const h of frame.headers) {
    if (h.key === key) return h.value;
  }
  return '';
}

export function headerInt(frame: Frame, key: string): number {
  const n = Number.parseInt(headerValue(frame, key), 10);
  return Number.isFinite(n) ? n : 0;
}

function appendVarint(out: number[], v: bigint): void {
  let value = BigInt.asUintN(64, v);
  while (value >= 0x80n) {
    out.push(Number((value & 0x7fn) | 0x80n));
    value >>= 7n;
  }
  out.push(Number(value));
}

function appendTag(out: number[], fieldNumber: number, wireType: number): void {
  appendVarint(out, BigInt((fieldNumber << 3) | wireType));
}

function appendVarintField(out: number[], fieldNumber: number, v: bigint): void {
  appendTag(out, fieldNumber, 0);
  appendVarint(out, v);
}

function appendBytesField(out: number[], fieldNumber: number, data: Uint8Array): void {
  appendTag(out, fieldNumber, 2);
  appendVarint(out, BigInt(data.length));
  for (let i = 0; i < data.length; i++) out.push(data[i]);
}

function appendStringField(out: number[], fieldNumber: number, text: string): void {
  appendBytesField(out, fieldNumber, encoder.encode(text));
}

/** Encodes a Frame in the exact field order expected by Feishu's long-connection gateway. */
export function marshalFrame(frame: Frame): Uint8Array {
  const out: number[] = [];
  appendVarintField(out, 1, frame.seqId);
  appendVarintField(out, 2, frame.logId);
  appendVarintField(out, 3, BigInt(frame.service | 0));
  appendVarintField(out, 4, BigInt(frame.method | 0));
  for (const h of frame.headers) {
    const hb: number[] = [];
    appendStringField(hb, 1, h.key);
    appendStringField(hb, 2, h.value);
    appendBytesField(out, 5, Uint8Array.from(hb));
  }
  appendStringField(out, 6, frame.payloadEncoding ?? '');
  appendStringField(out, 7, frame.payloadType ?? '');
  if (frame.payload !== undefined) {
    appendBytesField(out, 8, frame.payload);
  }
  appendStringField(out, 9, frame.logIdNew ?? '');
  return Uint8Array.from(out);
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length && shift < 64n) {
    const byte = buf[i++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: i };
    shift += 7n;
  }
  throw new Error('lark frame: malformed varint');
}

function eachField(
  buf: Uint8Array,
  fn: (fieldNumber: number, varint: bigint, bytes: Uint8Array | null) => void,
): void {
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    offset = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (fieldNumber <= 0) throw new Error('lark frame: invalid field number');
    switch (wireType) {
      case 0: {
        const v = readVarint(buf, offset);
        offset = v.next;
        fn(fieldNumber, v.value, null);
        break;
      }
      case 1: {
        if (offset + 8 > buf.length) throw new Error('lark frame: truncated 64-bit field');
        offset += 8;
        break;
      }
      case 2: {
        const len = readVarint(buf, offset);
        offset = len.next;
        const size = Number(len.value);
        if (size < 0 || offset + size > buf.length) throw new Error('lark frame: truncated length-delimited field');
        const slice = buf.subarray(offset, offset + size);
        offset += size;
        fn(fieldNumber, 0n, slice);
        break;
      }
      case 5: {
        if (offset + 4 > buf.length) throw new Error('lark frame: truncated 32-bit field');
        offset += 4;
        break;
      }
      default:
        throw new Error(`lark frame: unsupported wire type ${wireType}`);
    }
  }
}

/** Decodes a protobuf Frame; unknown fields are safely skipped. */
export function unmarshalFrame(buf: Uint8Array): Frame {
  const frame: Frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: '',
    payloadType: '',
    logIdNew: '',
  };
  eachField(buf, (num, v, data) => {
    switch (num) {
      case 1:
        frame.seqId = v;
        break;
      case 2:
        frame.logId = v;
        break;
      case 3:
        frame.service = Number(BigInt.asIntN(32, v));
        break;
      case 4:
        frame.method = Number(BigInt.asIntN(32, v));
        break;
      case 5: {
        if (!data) break;
        let key = '';
        let value = '';
        eachField(data, (hn, _hv, hdata) => {
          if (!hdata) return;
          if (hn === 1) key = decoder.decode(hdata);
          else if (hn === 2) value = decoder.decode(hdata);
        });
        frame.headers.push({ key, value });
        break;
      }
      case 6:
        if (data) frame.payloadEncoding = decoder.decode(data);
        break;
      case 7:
        if (data) frame.payloadType = decoder.decode(data);
        break;
      case 8:
        if (data) frame.payload = Uint8Array.from(data);
        break;
      case 9:
        if (data) frame.logIdNew = decoder.decode(data);
        break;
    }
  });
  return frame;
}
