// Minimal JSON-RPC 2.0 client: requests matched to responses by id, notifications passed on.
// Pure apart from the `send` callback it is given.

export interface RpcError {
	code: number;
	message: string;
}

export type Incoming =
	| { t: "notification"; method: string; params: unknown }
	/** A request from the server (e.g. an approval). Not ours to answer: we never subscribe to threads. */
	| { t: "request"; id: unknown; method: string }
	| { t: "response" }
	| { t: "invalid"; text: string };

export class RpcClient {
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private readonly send: (text: string) => void;

	constructor(send: (text: string) => void) {
		this.send = send;
	}

	request<T = unknown>(method: string, params: unknown = {}): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
			this.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
		});
	}

	notify(method: string, params?: unknown): void {
		this.send(JSON.stringify(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params }));
	}

	/** Handles one incoming message; settles the matching request if it is a response. */
	handle(text: string): Incoming {
		let m: Record<string, unknown>;
		try {
			m = JSON.parse(text) as Record<string, unknown>;
		} catch {
			return { t: "invalid", text };
		}
		if (!m || typeof m !== "object") return { t: "invalid", text };
		if (typeof m.method === "string") {
			return m.id !== undefined && m.id !== null ? { t: "request", id: m.id, method: m.method } : { t: "notification", method: m.method, params: m.params };
		}
		const p = typeof m.id === "number" ? this.pending.get(m.id) : undefined;
		if (!p) return { t: "response" }; // unknown id: nothing to settle
		this.pending.delete(m.id as number);
		if (m.error && typeof m.error === "object") {
			const e = m.error as RpcError;
			p.reject(new Error(`${String(e.message)} (${String(e.code)})`));
		} else p.resolve(m.result);
		return { t: "response" };
	}

	/** Rejects everything still waiting (the connection is gone). */
	failAll(reason: string): void {
		for (const p of this.pending.values()) p.reject(new Error(reason));
		this.pending.clear();
	}
}
