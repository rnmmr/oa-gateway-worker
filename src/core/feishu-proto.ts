/**
 * 极简 protobuf 编解码（仅覆盖飞书长连接 Frame/Header 所需子集）。
 * 无需 protobufjs，纯手写 varint / length-delimited，Node / Worker 双端可用。
 *
 * 不需要依赖：编解码是纯函数，无任何平台 API。
 */

// ── varint ─────────────────────────────────────────

/** 读一个 varint（返回 number，支持到 2^53 内的常规值；超范围用 BigInt 场景另行处理） */
export function readVarint(bytes: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = pos;
  for (;;) {
    if (i >= bytes.length) throw new Error("protobuf: varint 越界");
    const b = bytes[i++];
    // 用 BigInt 避免 JS 位运算在 >32bit 时的符号问题，再转回 number
    result += Number(BigInt(b & 0x7f) << BigInt(shift));
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 63) throw new Error("protobuf: varint 过长");
  }
  return { value: result, next: i };
}

/** 写 varint（把 number 当无符号处理） */
export function writeVarint(value: number): number[] {
  const out: number[] = [];
  let big = BigInt(value);
  for (;;) {
    const low = Number(big & 0x7fn);
    big >>= 7n;
    if (big === 0n) {
      out.push(low);
      break;
    }
    out.push(low | 0x80);
  }
  return out;
}

/** 读定长字节 */
function readBytes(bytes: Uint8Array, pos: number, len: number): Uint8Array {
  if (pos + len > bytes.length) throw new Error("protobuf: 字节串越界");
  return bytes.subarray(pos, pos + len);
}

/** 读 UTF-8 字符串（length-delimited） */
function readString(bytes: Uint8Array, pos: number): { value: string; next: number } {
  const len = readVarint(bytes, pos);
  const raw = readBytes(bytes, len.next, len.value);
  return { value: new TextDecoder().decode(raw), next: len.next + len.value };
}

// ── 消息结构 ───────────────────────────────────────

export interface WsHeader {
  key: string;
  value: string;
}

export interface WsFrame {
  seqId: number;
  logId: number;
  service: number;
  method: number; // 0=control 1=data
  headers: WsHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

/** 解码一帧 */
export function decodeFrame(buf: Uint8Array): WsFrame {
  const frame: WsFrame = { seqId: 0, logId: 0, service: 0, method: 0, headers: [] };
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    switch (field) {
      case 1: { const v = readVarint(buf, pos); frame.seqId = v.value; pos = v.next; break; } // uint64（按 number）
      case 2: { const v = readVarint(buf, pos); frame.logId = v.value; pos = v.next; break; }
      case 3: { const v = readVarint(buf, pos); frame.service = toSigned32(v.value); pos = v.next; break; }
      case 4: { const v = readVarint(buf, pos); frame.method = toSigned32(v.value); pos = v.next; break; }
      case 5: {
        // repeated Header
        const len = readVarint(buf, pos);
        pos = len.next;
        const end = pos + len.value;
        const h: WsHeader = { key: "", value: "" };
        while (pos < end) {
          const t = readVarint(buf, pos);
          pos = t.next;
          const f = t.value >>> 3;
          const w = t.value & 7;
          if (f === 1 && w === 2) { const s = readString(buf, pos); h.key = s.value; pos = s.next; }
          else if (f === 2 && w === 2) { const s = readString(buf, pos); h.value = s.value; pos = s.next; }
          else pos = skipField(buf, pos, w);
        }
        frame.headers.push(h);
        break;
      }
      case 6: { const s = readString(buf, pos); frame.payloadEncoding = s.value; pos = s.next; break; }
      case 7: { const s = readString(buf, pos); frame.payloadType = s.value; pos = s.next; break; }
      case 8: {
        // bytes
        const len = readVarint(buf, pos);
        frame.payload = readBytes(buf, len.next, len.value);
        pos = len.next + len.value;
        break;
      }
      case 9: { const s = readString(buf, pos); frame.logIdNew = s.value; pos = s.next; break; }
      default: pos = skipField(buf, pos, wire);
    }
  }
  return frame;
}

/** 编码一帧 */
export function encodeFrame(frame: WsFrame): Uint8Array {
  const parts: number[] = [];
  const push = (...b: number[]) => parts.push(...b);

  const pushVarintField = (field: number, value: number) => {
    push(...writeVarint((field << 3) | 0));
    push(...writeVarint(value));
  };
  const pushStringField = (field: number, value: string) => {
    const enc = new TextEncoder().encode(value);
    push(...writeVarint((field << 3) | 2));
    push(...writeVarint(enc.length));
    push(...enc);
  };
  const pushBytesField = (field: number, value: Uint8Array) => {
    push(...writeVarint((field << 3) | 2));
    push(...writeVarint(value.length));
    push(...value);
  };

  pushVarintField(1, frame.seqId);
  pushVarintField(2, frame.logId);
  pushVarintField(3, frame.service | 0);
  pushVarintField(4, frame.method | 0);
  for (const h of frame.headers) {
    // Header 子消息（length-delimited）
    const sub = encodeHeader(h);
    push(...writeVarint((5 << 3) | 2));
    push(...writeVarint(sub.length));
    push(...sub);
  }
  if (frame.payloadEncoding != null) pushStringField(6, frame.payloadEncoding);
  if (frame.payloadType != null) pushStringField(7, frame.payloadType);
  if (frame.payload != null) pushBytesField(8, frame.payload);
  if (frame.logIdNew != null) pushStringField(9, frame.logIdNew);

  return new Uint8Array(parts);
}

function encodeHeader(h: WsHeader): number[] {
  const parts: number[] = [];
  const pushStringField = (field: number, value: string) => {
    const enc = new TextEncoder().encode(value);
    parts.push(...writeVarint((field << 3) | 2));
    parts.push(...writeVarint(enc.length));
    parts.push(...enc);
  };
  pushStringField(1, h.key);
  pushStringField(2, h.value);
  return parts;
}

// ── 工具 ───────────────────────────────────────────

/** int32 解码（varint 的 32 位补码） */
function toSigned32(v: number): number {
  return v | 0;
}

/** 跳过未知字段（按 wire type） */
function skipField(buf: Uint8Array, pos: number, wire: number): number {
  switch (wire) {
    case 0: { const v = readVarint(buf, pos); return v.next; }
    case 1: return pos + 8;
    case 2: { const v = readVarint(buf, pos); return v.next + v.value; }
    case 5: return pos + 4;
    default: throw new Error(`protobuf: 不支持 wire type ${wire}`);
  }
}