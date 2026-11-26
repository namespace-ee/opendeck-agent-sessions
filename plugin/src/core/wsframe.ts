// Client side of a WebSocket (RFC 6455) over a plain byte stream, e.g. the stdio of `codex app-server proxy`,
// which relays the raw bytes of the daemon's control socket. Pure: bytes in, messages out.

export const OP = { cont: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;

export function upgradeRequest(key = "dGhlIHNhbXBsZSBub25jZQ=="): string {
	return (
		"GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
		`Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
	);
}

/** One client frame. Clients must mask; `mask` is 4 bytes (random in production, fixed in tests). */
export function encodeFrame(op: number, payload: Uint8Array, mask: Uint8Array): Buffer {
	const len = payload.length;
	let head: Buffer;
	if (len < 126) head = Buffer.from([0x80 | op, 0x80 | len]);
	else if (len < 65536) {
		head = Buffer.alloc(4);
		head[0] = 0x80 | op;
		head[1] = 0x80 | 126;
		head.writeUInt16BE(len, 2);
	} else {
		head = Buffer.alloc(10);
		head[0] = 0x80 | op;
		head[1] = 0x80 | 127;
		head.writeBigUInt64BE(BigInt(len), 2);
	}
	const body = Buffer.from(payload);
	for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
	return Buffer.concat([head, Buffer.from(mask), body]);
}

export type WsEvent =
	| { t: "open" }
	| { t: "text"; data: string }
	| { t: "ping"; data: Buffer }
	| { t: "close" }
	| { t: "error"; msg: string };

/** Feed it the server's bytes in any chunking; it returns what they completed. */
export class WsDecoder {
	private buf = Buffer.alloc(0);
	private open = false;
	private failed = false;
	private frag: Buffer[] = [];

	push(chunk: Uint8Array): WsEvent[] {
		if (this.failed) return [];
		this.buf = Buffer.concat([this.buf, chunk]);
		const out: WsEvent[] = [];
		if (!this.open) {
			const end = this.buf.indexOf("\r\n\r\n");
			if (end < 0) return out;
			const status = this.buf.subarray(0, this.buf.indexOf("\r\n")).toString();
			if (!/^HTTP\/1\.1 101\b/.test(status)) {
				this.failed = true;
				return [{ t: "error", msg: `no WebSocket upgrade: ${status.slice(0, 100)}` }];
			}
			this.buf = this.buf.subarray(end + 4);
			this.open = true;
			out.push({ t: "open" });
		}
		for (;;) {
			if (this.buf.length < 2) return out;
			const fin = (this.buf[0] & 0x80) !== 0;
			const op = this.buf[0] & 0x0f;
			const masked = (this.buf[1] & 0x80) !== 0; // servers don't mask, but tolerate it
			let len = this.buf[1] & 0x7f;
			let off = 2;
			if (len === 126) {
				if (this.buf.length < 4) return out;
				len = this.buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (this.buf.length < 10) return out;
				len = Number(this.buf.readBigUInt64BE(2));
				off = 10;
			}
			const maskOff = off;
			if (masked) off += 4;
			if (this.buf.length < off + len) return out;
			const payload = Buffer.from(this.buf.subarray(off, off + len));
			if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= this.buf[maskOff + (i & 3)];
			this.buf = this.buf.subarray(off + len);
			if (op === OP.ping) out.push({ t: "ping", data: payload });
			else if (op === OP.close) out.push({ t: "close" });
			else if (op === OP.text || op === OP.binary || op === OP.cont) {
				this.frag.push(payload);
				if (fin) {
					out.push({ t: "text", data: Buffer.concat(this.frag).toString("utf8") });
					this.frag = [];
				}
			}
			// pong and unknown control frames: ignored
		}
	}
}
