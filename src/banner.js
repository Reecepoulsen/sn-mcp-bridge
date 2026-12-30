/** The header on the help and the setup commands: a bridge from the AI to the instance, named on its deck. */

const BRIDGE = [
	"            ╻                                         ╻",
	"         ╭──╂──╮                                   ╭──╂──╮",
	"     ╭───╯│ ┃ │╰───╮                           ╭───╯│ ┃ │╰───╮",
	" ╭───╯│ │ │ ┃ │ │ │╰───────────────────────────╯│ │ │ ┃ │ │ │╰───╮",
	"AI ●━━┷━┷━┷━┻━┷━┷━┷━ s n · m c p · b r i d g e ━┷━┷━┷━┻━┷━┷━┷━━● ServiceNow",
];

/** Golden Gate: sunlight through orange to red, in the 256 colors most terminals have. */
const GRADIENT = [220, 214, 208, 202, 196];

/**
 * @name shade
 * @description Colors a line left to right, so the lines above and below it change color together.
 * @param {string} line - The text
 * @param {number} width - The width the gradient spans
 * @returns {string}
 */
function shade(line, width) {
	let out = "";
	let last;
	[...line].forEach((char, i) => {
		const color = GRADIENT[Math.min(GRADIENT.length - 1, Math.floor((i / width) * GRADIENT.length))];
		if (char !== " " && color !== last) {
			out += `\x1b[38;5;${color}m`;
			last = color;
		}
		out += char;
	});
	return `${out}\x1b[0m`;
}

/**
 * @name banner
 * @description The header, narrowed to one line where the drawing would wrap.
 * @param {string} version - The version to show
 * @param {object} stream - The terminal it is written to
 * @returns {string}
 */
export function banner(version, stream) {
	const columns = stream.columns || 80;
	const color = !process.env.NO_COLOR && process.env.TERM !== "dumb";
	const width = Math.max(...BRIDGE.map((line) => [...line].length));
	const full = columns >= width + 2;
	const art = full ? BRIDGE : ["●━┻━━┻━●"];
	const paint = (line) => (color && line ? shade(line, full ? width : [...line].length) : line);
	// The full drawing carries the name already.
	const tagline = `${full ? "" : "sn-mcp-bridge · "}your AI, connected to ServiceNow · v${version}`;
	return [
		"",
		...art.map((line) => (line ? `  ${paint(line)}` : "")),
		`  ${color ? `\x1b[2m${tagline}\x1b[0m` : tagline}`,
		"",
	].join("\n");
}
