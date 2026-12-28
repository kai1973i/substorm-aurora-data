/**
 * Minimal read-only NetCDF-4/HDF5 reader for the NCEI SOLAR-1 daily files
 * (`sci_mag-l3_solar1`, `sci_swips-l2_solar1`).
 *
 * Supported subset (the layout actually written by NCEI for these products):
 *   - HDF5 superblock version 2/3 with 8-byte offsets and lengths;
 *   - version 2 object headers with OCHK continuation chunks;
 *   - dense root links (Link Info + v2 B-tree type 5 + fractal heap with a
 *     direct root block or a one-row indirect root);
 *   - chunked datasets (layout version 3) with one deflate (gzip) filter and a
 *     version 1 chunk B-tree (`TREE`);
 *   - float32/float64/uint8/uint16/uint32/uint64 data with rank 1 or 2.
 *
 * Any other structure is rejected with an error instead of being guessed.
 * No dependency is added: zlib is part of Node.
 */
import { inflateSync } from "node:zlib";

export interface Nc4Dataset {
  name: string;
  dims: number[];
  /** Row-major values. Missing chunks are NaN. Fill values stay untouched. */
  data: Float64Array;
}

interface ObjectMessage {
  type: number;
  payload: Buffer;
}

interface FractalHeapHeader {
  addr: number;
  idLen: number;
  flags: number;
  maxMan: number;
  tableWidth: number;
  startBlock: number;
  maxDblock: number;
  maxHeapBits: number;
  rootAddr: number;
  curRows: number;
}

interface BTreeHeader {
  type: number;
  recSize: number;
  depth: number;
  rootAddr: number;
  nroot: number;
}

type ValueKind = "f4" | "f8" | "u1" | "u2" | "u4" | "u8";

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

function readUInt(buf: Buffer, offset: number, size: number): number {
  if (offset < 0 || size < 1 || offset + size > buf.length) {
    throw new Error("nc4: Lesezugriff außerhalb der Datei.");
  }
  if (size === 1) return buf[offset];
  if (size === 2) return buf.readUInt16LE(offset);
  if (size === 4) return buf.readUInt32LE(offset);
  if (size === 8) {
    const value = buf.readBigUInt64LE(offset);
    if (value > MAX_SAFE_BIG) throw new Error("nc4: 64-Bit-Wert zu groß.");
    return Number(value);
  }
  let value = 0;
  for (let i = size - 1; i >= 0; i--) value = value * 256 + buf[offset + i];
  if (!Number.isSafeInteger(value)) throw new Error("nc4: Ganzzahl zu groß.");
  return value;
}

export class Nc4File {
  private readonly buf: Buffer;
  private readonly offsetSize: number;
  private readonly lengthSize: number;
  private readonly links = new Map<string, number>();
  private readonly cache = new Map<string, Nc4Dataset>();

  constructor(buffer: Buffer) {
    this.buf = buffer;
    const signature = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buffer.length < 64 || !buffer.subarray(0, 8).equals(signature)) {
      throw new Error("nc4: keine HDF5-Datei.");
    }
    const version = buffer[8];
    if (version !== 2 && version !== 3) {
      throw new Error(`nc4: Superblock-Version ${version} wird nicht unterstützt.`);
    }
    this.offsetSize = buffer[9];
    this.lengthSize = buffer[10];
    if (this.offsetSize !== 8 || this.lengthSize !== 8) {
      throw new Error("nc4: nur 8-Byte-Adressen und -Längen werden unterstützt.");
    }
    const p = 12; // version, size of offsets, size of lengths, flags
    // base address, superblock extension address, end-of-file address, root header
    const rootAddr = readUInt(buffer, p + 3 * this.offsetSize, this.offsetSize);
    this.readRootLinks(rootAddr);
  }

  dataset(name: string): Nc4Dataset {
    const cached = this.cache.get(name);
    if (cached) return cached;
    const headerAddr = this.links.get(name);
    if (headerAddr === undefined) throw new Error(`nc4: Dataset fehlt: ${name}`);
    const result = this.readDataset(name, headerAddr);
    this.cache.set(name, result);
    return result;
  }

  private expectSig(offset: number, sig: string): void {
    if (offset < 0 || offset + 4 > this.buf.length) {
      throw new Error(`nc4: Struktur außerhalb der Datei (${sig}).`);
    }
    if (this.buf.toString("latin1", offset, offset + 4) !== sig) {
      throw new Error(`nc4: Signatur ${sig} fehlt bei Offset ${offset}.`);
    }
  }

  private readU64(offset: number): number {
    return readUInt(this.buf, offset, this.offsetSize);
  }

  private parseObjectHeader(addr: number): ObjectMessage[] {
    const messages: ObjectMessage[] = [];
    const parseChunk = (start: number, continuation: boolean, limit?: number): void => {
      let p: number;
      let end: number;
      let trackOrder: boolean;
      if (!continuation) {
        this.expectSig(start, "OHDR");
        const flags = this.buf[start + 5];
        p = start + 6;
        if (flags & 0x20) p += 16;
        if (flags & 0x10) p += 4;
        const width = 1 << (flags & 0x03);
        const chunkSize = readUInt(this.buf, p, width);
        p += width;
        end = p + chunkSize;
        trackOrder = (flags & 0x04) !== 0;
      } else {
        this.expectSig(start, "OCHK");
        if (limit === undefined) throw new Error("nc4: OCHK-Länge fehlt.");
        p = start + 4;
        end = limit;
        trackOrder = true;
      }
      if (end > this.buf.length) throw new Error("nc4: Objekt-Header zu lang.");
      while (p + 4 <= end) {
        const type = this.buf[p];
        const size = this.buf.readUInt16LE(p + 1);
        p += 4;
        if (type === 0) break; // NIL padding to the end of the chunk
        if (trackOrder) p += 2;
        if (p + size > end) {
          throw new Error(`nc4: Nachricht ragt aus dem Header (Typ ${type}, Größe ${size}).`);
        }
        const payload = this.buf.subarray(p, p + size);
        messages.push({ type, payload });
        p += size;
        if (type === 16) {
          const co = readUInt(this.buf, p - size, 8);
          const len = readUInt(this.buf, p - size + 8, 8);
          if (len < 8) throw new Error("nc4: ungültige OCHK-Länge.");
          parseChunk(co, true, co + len - 4);
        }
      }
    };
    parseChunk(addr, false);
    return messages;
  }

  private readFractalHeapHeader(addr: number): FractalHeapHeader {
    this.expectSig(addr, "FRHP");
    const p = addr + 4;
    const version = this.buf[p];
    if (version !== 0) throw new Error("nc4: Fractal-Heap-Version unbekannt.");
    const idLen = this.buf.readUInt16LE(p + 1);
    const filterLen = this.buf.readUInt16LE(p + 3);
    const flags = this.buf[p + 5];
    const maxMan = this.buf.readUInt32LE(p + 6);
    if (filterLen !== 0) throw new Error("nc4: gefilterte Heaps werden nicht unterstützt.");
    let q = p + 10 + 12 * 8;
    const tableWidth = this.buf.readUInt16LE(q);
    q += 2;
    const startBlock = this.readU64(q);
    q += 8;
    const maxDblock = this.readU64(q);
    q += 8;
    const maxHeapBits = this.buf.readUInt16LE(q);
    q += 2;
    q += 2; // starting rows in root indirect block
    const rootAddr = this.readU64(q);
    q += 8;
    const curRows = this.buf.readUInt16LE(q);
    return { addr, idLen, flags, maxMan, tableWidth, startBlock, maxDblock, maxHeapBits, rootAddr, curRows };
  }

  private readBTreeHeader(addr: number): BTreeHeader {
    this.expectSig(addr, "BTHD");
    const p = addr + 4;
    const version = this.buf[p];
    if (version !== 0) throw new Error("nc4: B-tree-Version unbekannt.");
    const type = this.buf[p + 1];
    const recSize = this.buf.readUInt16LE(p + 6);
    const depth = this.buf.readUInt16LE(p + 8);
    const rootAddr = this.readU64(p + 12);
    const nroot = this.buf.readUInt16LE(p + 20);
    return { type, recSize, depth, rootAddr, nroot };
  }

  private heapObject(heap: FractalHeapHeader, heapId: Buffer): Buffer {
    const type = (heapId[0] >> 4) & 0x03;
    if (type !== 0) throw new Error("nc4: nur verwaltete Heap-Objekte werden unterstützt.");
    const offBytes = Math.ceil(heap.maxHeapBits / 8);
    const limit = Math.min(heap.maxDblock, heap.maxMan);
    const lenBits = limit > 1 ? Math.ceil(Math.log2(limit)) : 0;
    const lenBytes = Math.ceil(lenBits / 8);
    if (heapId.length < 1 + offBytes + lenBytes) throw new Error("nc4: Heap-ID zu kurz.");
    const offset = readUInt(heapId, 1, offBytes);
    const length = readUInt(heapId, 1 + offBytes, lenBytes);
    let blockAddr: number;
    let blockOffset: number;
    if (heap.curRows === 0) {
      blockAddr = heap.rootAddr;
      blockOffset = 0;
    } else if (heap.curRows === 1) {
      this.expectSig(heap.rootAddr, "FHIB");
      let q = heap.rootAddr + 5;
      const headerAddr = this.readU64(q);
      if (headerAddr !== heap.addr) throw new Error("nc4: Heap-Adresse stimmt nicht.");
      q += 8 + offBytes; // block offset of the indirect block
      const blockSize = heap.startBlock;
      const index = Math.floor(offset / blockSize);
      if (index >= heap.tableWidth) throw new Error("nc4: Heap-Offset außerhalb des Blocks.");
      blockAddr = this.readU64(q + index * 8);
      blockOffset = index * blockSize;
    } else {
      throw new Error("nc4: indirekte Heap-Wurzeln mit mehr als einer Zeile werden nicht unterstützt.");
    }
    this.expectSig(blockAddr, "FHDB");
    if (this.readU64(blockAddr + 5) !== heap.addr) throw new Error("nc4: Direct-Block-Verweis stimmt nicht.");
    const storedOffset = readUInt(this.buf, blockAddr + 13, offBytes);
    if (storedOffset !== blockOffset) throw new Error("nc4: Direct-Block-Offset stimmt nicht.");
    const start = blockAddr + (offset - blockOffset);
    if (start + length > this.buf.length) throw new Error("nc4: Heap-Objekt außerhalb der Datei.");
    return this.buf.subarray(start, start + length);
  }

  private readRootLinks(rootAddr: number): void {
    const messages = this.parseObjectHeader(rootAddr);
    const linkInfo = messages.find((m) => m.type === 2);
    if (!linkInfo) throw new Error("nc4: dichter Link-Index fehlt.");
    const pl = linkInfo.payload;
    let q = 0;
    const version = pl[q++];
    if (version !== 0) throw new Error("nc4: Link-Info-Version unbekannt.");
    const flags = pl[q++];
    if (flags & 0x01) q += 8; // maximum creation index
    const heapAddr = readUInt(pl, q, 8);
    q += 8;
    const nameBtreeAddr = readUInt(pl, q, 8);
    q += 8;
    const heap = this.readFractalHeapHeader(heapAddr);
    const btree = this.readBTreeHeader(nameBtreeAddr);
    if (btree.type !== 5 || btree.depth !== 0) {
      throw new Error("nc4: unerwarteter Link-Index (nur Typ 5, Tiefe 0).");
    }
    this.expectSig(btree.rootAddr, "BTLF");
    let rec = btree.rootAddr + 6;
    for (let i = 0; i < btree.nroot; i++) {
      if (rec + btree.recSize > this.buf.length) throw new Error("nc4: Link-Record außerhalb der Datei.");
      const record = this.buf.subarray(rec, rec + btree.recSize);
      rec += btree.recSize;
      if (record.length < 4 + heap.idLen) throw new Error("nc4: Link-Record zu kurz.");
      const object = this.heapObject(heap, record.subarray(4, 4 + heap.idLen));
      if (object.length < 2 || object[0] !== 1) throw new Error("nc4: Link-Nachricht unbekannt.");
      const linkFlags = object[1];
      let p = 2;
      if (linkFlags & 0x04) p += 8; // creation order
      const nameLenSize = 1 << (linkFlags & 0x03);
      const nameLen = readUInt(object, p, nameLenSize);
      p += nameLenSize;
      let linkType = 0;
      if (linkFlags & 0x08) linkType = object[p++];
      if (linkFlags & 0x10) throw new Error("nc4: Link-Info-Nachrichten werden nicht unterstützt.");
      if (p + nameLen + 8 > object.length) throw new Error("nc4: Link-Nachricht zu kurz.");
      const name = object.toString("utf8", p, p + nameLen);
      p += nameLen;
      if (linkType !== 0) continue; // only hard links are relevant
      const headerAddr = readUInt(object, p, 8);
      this.links.set(name, headerAddr);
    }
  }

  private readDataset(name: string, headerAddr: number): Nc4Dataset {
    const messages = this.parseObjectHeader(headerAddr);
    let dims: number[] | null = null;
    let kind: ValueKind | null = null;
    let dtypeSize = 0;
    let layout: Buffer | null = null;
    let filter: Buffer | null = null;
    for (const message of messages) {
      if (message.type === 1) {
        const pl = message.payload;
        if (pl.length < 4 || pl[0] !== 2) throw new Error(`nc4: Dataspace unbekannt (${name}).`);
        const rank = pl[1];
        if (rank !== 1 && rank !== 2) throw new Error(`nc4: Rang ${rank} wird nicht unterstützt.`);
        dims = [];
        for (let i = 0; i < rank; i++) dims.push(readUInt(pl, 4 + 8 * i, 8));
      } else if (message.type === 3) {
        const pl = message.payload;
        const cls = pl[0] & 0x0f;
        dtypeSize = pl.readUInt32LE(4);
        if (cls === 1 && dtypeSize === 4) kind = "f4";
        else if (cls === 1 && dtypeSize === 8) kind = "f8";
        else if (cls === 0 && dtypeSize === 1) kind = "u1";
        else if (cls === 0 && dtypeSize === 2) kind = "u2";
        else if (cls === 0 && dtypeSize === 4) kind = "u4";
        else if (cls === 0 && dtypeSize === 8) kind = "u8";
        else throw new Error(`nc4: Datentyp wird nicht unterstützt (${name}).`);
      } else if (message.type === 8) {
        layout = message.payload;
      } else if (message.type === 11) {
        filter = message.payload;
      }
    }
    if (!dims || !kind || !layout || !filter) {
      throw new Error(`nc4: unvollständige Dataset-Metadaten (${name}).`);
    }
    if (layout[0] !== 3 || layout[1] !== 2) {
      throw new Error(`nc4: nur Layout v3, chunked, wird unterstützt (${name}).`);
    }
    if (filter[0] !== 2 || filter[1] !== 1 || filter[2] !== 1) {
      throw new Error(`nc4: nur ein Deflate-Filter wird unterstützt (${name}).`);
    }
    const ndims = layout[2] - 1;
    if (ndims !== dims.length || (ndims !== 1 && ndims !== 2)) {
      throw new Error(`nc4: Chunk-Rang passt nicht (${name}).`);
    }
    const chunkIndexAddr = readUInt(layout, 3, 8);
    const chunkDims: number[] = [];
    for (let i = 0; i < ndims; i++) chunkDims.push(layout.readUInt32LE(11 + 4 * i));
    const elementSize = layout.readUInt32LE(11 + 4 * ndims);
    if (elementSize !== dtypeSize) throw new Error(`nc4: Elementgröße passt nicht (${name}).`);

    const total = dims.reduce((a, b) => a * b, 1);
    const data = new Float64Array(total);
    data.fill(Number.NaN);
    const keySize = 8 + 8 * (ndims + 1);
    const chunks: { offs: number[]; child: number; csize: number; mask: number }[] = [];
    const walk = (addr: number, level: number): void => {
      this.expectSig(addr, "TREE");
      if (this.buf[addr + 4] !== 1) throw new Error(`nc4: Chunk-Baumtyp unbekannt (${name}).`);
      if (this.buf[addr + 5] !== level) throw new Error(`nc4: Chunk-Baumebene stimmt nicht (${name}).`);
      const count = this.buf.readUInt16LE(addr + 6);
      let q = addr + 24;
      for (let i = 0; i < count; i++) {
        const keyStart = q;
        q += keySize;
        const child = this.readU64(q);
        q += 8;
        const csize = this.buf.readUInt32LE(keyStart);
        const mask = this.buf.readUInt32LE(keyStart + 4);
        if (level === 0) {
          const offs: number[] = [];
          for (let d = 0; d <= ndims; d++) offs.push(this.readU64(keyStart + 8 + 8 * d));
          chunks.push({ offs, child, csize, mask });
        } else {
          walk(child, level - 1);
        }
      }
    };
    walk(chunkIndexAddr, this.buf[chunkIndexAddr + 5]);

    const chunkValues = chunkDims.reduce((a, b) => a * b, 1);
    const readValue = (raw: Buffer, index: number): number => {
      const o = index * dtypeSize;
      if (kind === "f4") return raw.readFloatLE(o);
      if (kind === "f8") return raw.readDoubleLE(o);
      if (kind === "u1") return raw[o];
      if (kind === "u2") return raw.readUInt16LE(o);
      if (kind === "u4") return raw.readUInt32LE(o);
      const big = raw.readBigUInt64LE(o);
      if (big > MAX_SAFE_BIG) throw new Error(`nc4: uint64-Wert zu groß (${name}).`);
      return Number(big);
    };

    for (const chunk of chunks) {
      if (chunk.csize === 0) continue;
      if (chunk.mask !== 0) throw new Error(`nc4: Filtermaske wird nicht unterstützt (${name}).`);
      const compressed = this.buf.subarray(chunk.child, chunk.child + chunk.csize);
      const raw = inflateSync(compressed);
      if (raw.length !== chunkValues * dtypeSize) {
        throw new Error(`nc4: entpackte Chunk-Größe passt nicht (${name}).`);
      }
      if (ndims === 1) {
        const c0 = chunkDims[0];
        for (let i = 0; i < c0; i++) {
          const gi = chunk.offs[0] + i;
          if (gi >= dims[0]) continue;
          data[gi] = readValue(raw, i);
        }
      } else {
        const c0 = chunkDims[0];
        const c1 = chunkDims[1];
        for (let i = 0; i < c0; i++) {
          const gi = chunk.offs[0] + i;
          if (gi >= dims[0]) continue;
          for (let j = 0; j < c1; j++) {
            const gj = chunk.offs[1] + j;
            if (gj >= dims[1]) continue;
            data[gi * dims[1] + gj] = readValue(raw, i * c1 + j);
          }
        }
      }
    }
    return { name, dims, data };
  }
}
