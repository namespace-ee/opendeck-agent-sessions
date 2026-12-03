// SVG documents people give us (an overview key's custom icon): read just enough to draw one inside a key image. Pure.
//
// Not a full sanitiser. It removes what has no business in a key image (scripts, foreignObject, event handlers,
// links and url()s leaving the document, @import) with a few patterns; the rest of the document is kept as written.
// What keeps this safe enough is where it ends up: a key image is an SVG shown as an image, where scripts don't run.

export interface Svg {
	/** The root's viewBox, or one made from its width and height ("0 0 24 24" without either). */
	viewBox: string;
	/** Root attributes its drawing inherits (a stroke icon's fill="none" stroke="currentColor" stroke-width="2"). */
	paint: Array<[string, string]>;
	/** What is inside the root, filtered. */
	body: string;
}

const PAINT = /(?:^|\s)(fill|fill-rule|fill-opacity|stroke|stroke-width|stroke-linecap|stroke-linejoin|stroke-miterlimit|stroke-dasharray|stroke-dashoffset|stroke-opacity|clip-rule|opacity)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** A url() other than to an internal #reference. */
const EXTERNAL_URL = /url\(\s*(?!["']?#)[^)]*\)/gi;

/** Undefined if `doc` isn't an SVG document (it must end with its <svg> root; what comes before it is ignored). */
export function readSvg(doc: string): Svg | undefined {
	const m = /<svg\b([^>]*)>([\s\S]*)<\/svg>$/.exec(doc.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, "").trim());
	if (!m) return undefined;
	const attrs = m[1];
	const num = (k: string) => Number(new RegExp(`(?:^|\\s)${k}\\s*=\\s*["']\\s*([\\d.]+)`).exec(attrs)?.[1]);
	const viewBox = /(?:^|\s)viewBox\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] ?? (num("width") && num("height") ? `0 0 ${num("width")} ${num("height")}` : "0 0 24 24");
	const paint = [...attrs.matchAll(PAINT)].map((a): [string, string] => [a[1], a[2] ?? a[3]]).filter(([, v]) => !/url\(\s*(?!["']?#)/i.test(v));
	const body = m[2]
		.replace(/<title>[\s\S]*?<\/title>/g, "")
		.replace(/<(script|foreignObject)\b[^>]*\/>/gi, "")
		.replace(/<(script|foreignObject)\b[\s\S]*?(?:<\/\1>|$)/gi, "")
		.replace(/<(animate|set)\b[^>]*attributeName\s*=\s*["'](?:xlink:)?href["'][^>]*>/gi, "")
		.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, "")
		.replace(/\s(?:xlink:)?href\s*=\s*("(?!#)[^"]*"|'(?!#)[^']*')/gi, "")
		.replace(/@import[^;]*;?/gi, "")
		.replace(EXTERNAL_URL, "none");
	return { viewBox, paint, body };
}
