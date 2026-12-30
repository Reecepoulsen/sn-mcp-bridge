/**
 * Terminal prompts shared by the setup commands. They draw on stderr so stdout stays clean. The
 * prompt library is loaded on first use, so the MCP server itself never imports it.
 */

const clack = () => import("@clack/prompts");
const output = process.stderr;

/** The person pressed Ctrl+C or Escape at a question. */
export class Cancelled extends Error {
	constructor() {
		super("Cancelled.");
		this.name = "Cancelled";
	}
}

/**
 * @name askValue
 * @description Asks for a line of text on the terminal. A secret is masked. Cancelling throws.
 * @param {string} question - The prompt to show
 * @param {object} [options]
 * @param {boolean} [options.secret] - Hide what is typed
 * @param {string} [options.placeholder] - Hint shown while nothing is typed
 * @param {function} [options.validate] - Says what is wrong with an answer, or returns undefined
 * @returns {Promise<string>}
 */
export async function askValue(question, { secret = false, placeholder, validate } = {}) {
	const { text, password, isCancel } = await clack();
	const check = validate && ((value) => validate(value ?? ""));
	const answer = secret
		? await password({ message: question, validate: check, output })
		: await text({ message: question, placeholder, validate: check, output });
	if (isCancel(answer)) throw new Cancelled();
	return answer ?? "";
}

/**
 * @name askToConfirm
 * @description Asks a yes/no question on the terminal. Cancelling is no.
 * @param {string} question - The question to show
 * @param {object} [options]
 * @param {boolean} [options.defaultYes] - Whether the question starts on yes
 * @returns {Promise<boolean>}
 */
export async function askToConfirm(question, { defaultYes = false } = {}) {
	const { confirm, isCancel } = await clack();
	const answer = await confirm({ message: question, initialValue: defaultYes, output });
	return !isCancel(answer) && answer;
}

/**
 * @name askChoice
 * @description Shows a list to move through with the arrow keys, starting on the first. Cancelling throws.
 * @param {string} question - The heading to show
 * @param {Array<{ value: string, label: string, hint?: string }>} options - The choices
 * @returns {Promise<string>} The chosen value
 */
export async function askChoice(question, options) {
	const { select, isCancel } = await clack();
	const answer = await select({ message: question, options, output });
	if (isCancel(answer)) throw new Cancelled();
	return answer;
}

/**
 * @name askMany
 * @description Shows a list where any number can be ticked. Cancelling throws.
 * @param {string} question - The heading to show
 * @param {Array<{ value: string, label: string, hint?: string }>} options - The choices
 * @param {string[]} [ticked] - Values ticked to begin with
 * @returns {Promise<string[]>} The ticked values, possibly none
 */
export async function askMany(question, options, ticked = []) {
	const { multiselect, isCancel } = await clack();
	const answer = await multiselect({ message: question, options, initialValues: ticked, required: false, output });
	if (isCancel(answer)) throw new Cancelled();
	return answer;
}

/**
 * @name showBusy
 * @description Shows a spinner while work is under way. Nothing is drawn when stderr is not a terminal.
 * @param {string} label - What is being done
 * @returns {Promise<function>} Ends the spinner; pass false when the work failed
 */
export async function showBusy(label) {
	if (!output.isTTY) return () => {};
	const { spinner } = await clack();
	const spin = spinner({ output });
	spin.start(label);
	return (ok = true) => (ok ? spin.stop(label) : spin.error(label));
}
