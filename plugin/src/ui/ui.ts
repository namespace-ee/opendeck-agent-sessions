// UI adapters: how a session's terminal is shown. A UI opens a terminal window running an argv it is given,
// and finds, focuses, titles and closes its windows. UIs know nothing about hosts or agents.

/** Opaque, prefixed by the adapter that made it (Plasma 6: "konsole:<pid>"). */
export type WindowRef = string;

export interface UiAdapter {
	readonly id: string;
	/** Opens a terminal window titled `title` that runs `argv`, starting in `cwd` if it is a directory on
	 *  this computer (else the home directory: never the plugin's own, which agents don't trust). */
	open(title: string, argv: string[], cwd?: string): Promise<WindowRef | undefined>;
	/** Synchronous, so key handling stays synchronous; backed by whatever refresh() last saw. */
	isOpen(ref: WindowRef | undefined): boolean;
	/** Re-reads which windows exist. Once per round. */
	refresh(): Promise<void>;
	close(ref: WindowRef): void;
	focus(ref: WindowRef): Promise<void>;
	setTitle(ref: WindowRef, title: string): Promise<void>;
	/** Taskbar attention without changing focus. */
	setAttention(ref: WindowRef, on: boolean): Promise<void>;
	/** Window title for a session; escaping is the terminal's business. */
	windowTitle(label: string, name: string, state: string): string;
}
