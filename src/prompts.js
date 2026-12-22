/**
 * Terminal prompts shared by the setup commands. They write to stderr so stdout stays clean, and
 * closed input counts as no answer.
 */

import readline from "node:readline";
import { Writable } from "node:stream";

/**
 * @name askValue
 * @description Asks for a line of text on the terminal. A secret is not echoed. Closed input is empty.
 * @param {string} question - The prompt to show
 * @param {object} [options]
 * @param {boolean} [options.secret] - Hide what is typed
 * @returns {Promise<string>}
 */
export function askValue(question, { secret = false } = {}) {
	const output = new Writable({
		write(chunk, encoding, done) {
			if (!secret || !this.hidden) process.stderr.write(chunk, encoding);
			done();
		},
	});
	const prompt = readline.createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
	return new Promise((resolve) => {
		prompt.on("close", () => resolve(""));
		prompt.question(question, (answer) => {
			output.hidden = false;
			if (secret) process.stderr.write("\n");
			resolve(answer);
			prompt.close();
		});
		output.hidden = true;
	});
}

/**
 * @name askToConfirm
 * @description Asks a yes/no question on the terminal. Closed input is no.
 * @param {string} question - The question to show, ending in the [y/N] or [Y/n] hint
 * @param {object} [options]
 * @param {boolean} [options.defaultYes] - Whether an empty answer means yes
 * @returns {Promise<boolean>}
 */
export function askToConfirm(question, { defaultYes = false } = {}) {
	const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
	return new Promise((resolve) => {
		prompt.on("close", () => resolve(false));
		prompt.question(question, (answer) => {
			const text = answer.trim();
			resolve(text ? /^y(es)?$/i.test(text) : defaultYes);
			prompt.close();
		});
	});
}

/**
 * @name askChoice
 * @description Shows a numbered list and asks for one. An empty answer picks the first. The answer
 * can be the number or the value itself. Anything else asks again.
 * @param {string} question - The heading to show
 * @param {Array<{ value: string, label: string }>} options - The choices
 * @returns {Promise<string>} The chosen value, or "" when input closed
 */
export async function askChoice(question, options) {
	const list = options.map((option, index) => `  ${index + 1}) ${option.label}`).join("\n");
	for (;;) {
		const answer = (await askValue(`${question}\n${list}\nChoice [1]: `)).trim().toLowerCase();
		if (process.stdin.readableEnded && !answer) return "";
		if (!answer) return options[0].value;
		const picked = options[Number(answer) - 1] || options.find((option) => option.value === answer);
		if (picked) return picked.value;
		process.stderr.write(`"${answer}" is not one of the choices.\n`);
	}
}
