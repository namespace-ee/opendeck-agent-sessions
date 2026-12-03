// Minimal Stream Deck / OpenAction plugin protocol client (what OpenDeck speaks).
// OpenDeck starts the plugin with: -port P -pluginUUID U -registerEvent registerPlugin -info JSON
// and the plugin connects to ws://127.0.0.1:P. Uses Node's built-in WebSocket (Node >= 22).

export interface LaunchArgs {
	port: number;
	pluginUUID: string;
	registerEvent: string;
	info: unknown;
}

export function parseLaunchArgs(argv: readonly string[]): LaunchArgs {
	const get = (k: string) => {
		const i = argv.indexOf(`-${k}`);
		if (i < 0 || i + 1 >= argv.length) throw new Error(`missing -${k}`);
		return argv[i + 1];
	};
	let info: unknown = {};
	try {
		info = JSON.parse(get("info"));
	} catch {
		/* optional */
	}
	return { port: Number(get("port")), pluginUUID: get("pluginUUID"), registerEvent: get("registerEvent"), info };
}

export interface InstancePayload {
	settings?: Record<string, unknown>;
	coordinates?: { row: number; column: number };
	controller?: string;
	state?: number;
}

export interface InboundEvent {
	event: string;
	action?: string;
	context?: string;
	device?: string;
	payload?: InstancePayload & { settings?: Record<string, unknown>; type?: string };
}

export type Handler = (e: InboundEvent) => void;

export class OpenDeckClient {
	private ws: WebSocket | undefined;
	private queue: string[] = [];
	private handlers: Handler[] = [];
	private readonly args: LaunchArgs;

	/** When OpenDeck closes the connection (it quit, or reloads the plugin). Default: exit. */
	onClose: () => void = () => process.exit(0);

	constructor(args: LaunchArgs) {
		this.args = args;
	}

	connect(): Promise<void> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${this.args.port}`);
			this.ws = ws;
			ws.onopen = () => {
				ws.send(JSON.stringify({ event: this.args.registerEvent, uuid: this.args.pluginUUID }));
				for (const m of this.queue.splice(0)) ws.send(m);
				resolve();
			};
			ws.onerror = () => reject(new Error("websocket error"));
			ws.onclose = () => this.onClose(); // OpenDeck went away or reloaded us
			ws.onmessage = (m) => {
				let e: InboundEvent;
				try {
					e = JSON.parse(String(m.data));
				} catch {
					return;
				}
				for (const h of this.handlers) h(e);
			};
		});
	}

	on(h: Handler): void {
		this.handlers.push(h);
	}

	private send(msg: object): void {
		const s = JSON.stringify(msg);
		if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(s);
		else this.queue.push(s);
	}

	setImage(context: string, image: string): void {
		this.send({ event: "setImage", context, payload: { image, target: 0 } });
	}
	setTitle(context: string, title: string): void {
		this.send({ event: "setTitle", context, payload: { title, target: 0 } });
	}
	/** One key's own settings; OpenDeck keeps them with the key in its profile. */
	setSettings(context: string, payload: object): void {
		this.send({ event: "setSettings", context, payload });
	}
	getGlobalSettings(): void {
		this.send({ event: "getGlobalSettings", context: this.args.pluginUUID });
	}
	setGlobalSettings(payload: object): void {
		this.send({ event: "setGlobalSettings", context: this.args.pluginUUID, payload });
	}
	sendToPropertyInspector(action: string, context: string, payload: object): void {
		this.send({ event: "sendToPropertyInspector", action, context, payload });
	}
	log(message: string): void {
		this.send({ event: "logMessage", payload: { message } });
	}
}
