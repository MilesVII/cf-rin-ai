export function safe<T>(cb: () => T): (T | null) {
	try {
		return cb();
	} catch(e){
		return null;
	}
}

export type NothrowResult<T, E> = {
	success: true,
	value: T
} | {
	success: false,
	error: E
};

export function nothrow<T>(cb: () => T): NothrowResult<T, any> {
	try {
		return { success: true, value: cb() };
	} catch (error: any) {
		return { success: false, error };
	}
}

export function nothrowAsync<T>(cb: Promise<T>): Promise<NothrowResult<T, any>> {
	return new Promise(resolve => {
		cb
			.then(value => resolve({ success: true, value }))
			.catch(error => resolve({ success: false, error }))
	});
}

export function nothrowParse(raw: string) {
	const result = nothrow(() => JSON.parse(raw));
	return result.success ? result.value : null;
}

export function last<T>(arr: T[]): T {
	return arr[arr.length - 1];
}

export function unique<T>(arr: T[]): T[] {
	return arr.filter((v, i, a) => !a.slice(i + 1).find(x => x == v))
}

export function range(from: number, to: number): number[] {
	const r = [];
	for (let i = from; i < to; ++i)
		r.push(i);
	return r;
}

export function chunk<T>(a: T[], chunksize: number): T[][] {
	let r = [];
	for (let i = 0; i < a.length; i += chunksize){
		r.push(a.slice(i, i + chunksize));
	}
	return r;
}

export async function tg(command: string, payload: any, token: string) {
	const url = `https://api.telegram.org/bot${token}/${command}`;
	const body = JSON.stringify(payload);
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json"
		},
		body
	});

	if (!response.ok) {
		// clone so callers can still read the body
		const error = await response.clone().text();
		console.error(`tg ${command} failed with ${response.status}: ${error}\npayload: ${body.slice(0, 1000)}`);
	}
	return response;
}

export const TG_TEXT_LIMIT = 4096;

// shown while waiting for an LLM response, then edited into the answer
export const TG_PLACEHOLDER = "...";

export async function tgMessageId(response: Response): Promise<number | null> {
	if (!response.ok) return null;
	const data = await response.json() as any;
	return data?.result?.message_id ?? null;
}

// edits the placeholder into `text`; sends a new message via `fallback`
// when there is no placeholder or the edit failed
export async function tgFillPlaceholder(
	chat: string | number,
	placeholderId: number | null,
	text: string,
	token: string,
	fallback: () => Promise<Response>
) {
	if (placeholderId !== null) {
		const response = await tg("editMessageText", {
			chat_id: chat,
			message_id: placeholderId,
			text
		}, token);
		if (response.ok) return response;
	}
	return fallback();
}

export function splitText(text: string, limit: number): string[] {
	const parts: string[] = [];
	let rest = text;
	while (rest.length > limit) {
		const newline = rest.lastIndexOf("\n", limit);
		const cut = newline > limit / 2 ? newline : limit;
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\n/, "");
	}
	parts.push(rest);
	return parts;
}

export function tgReport(message: string, token: string, me: string | number){
	return tg("sendMessage", {
		chat_id: me,
		text: message
	}, token);
}

export function parseTelegramTarget(raw: string){
	if (raw.startsWith("@")) return raw;
	try {
		return parseInt(raw, 10);
	} catch(e){
		console.error(e);
		return null;
	}
}

export async function sleep(ms: number){
	return new Promise(resolve => setTimeout(resolve, ms));
}

// every character MarkdownV2 reserves, see https://core.telegram.org/bots/api#markdownv2-style
export function escapeMarkdown(raw: string){
	return raw.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");
}

export function pickRandom<T>(array: T[], random = Math.random()): T {
	return array[Math.floor(array.length * random)]
}

export function popRandom<T>(array: T[], random = Math.random()): T {
	const index = Math.floor(array.length * random);
	return array.splice(index, 1)[0];
}

export type AIConversations = Record<number, {
	previous: number | null,
	text: string,
	fromUser: boolean
}>;

export function recoverConversationChain(conversations: AIConversations, lastId: number) {
	const messages: [fromUser: boolean, text: string][] = [];
	let head = lastId;
	
	while (conversations[head]) {
		const msg = conversations[head];
		messages.push([msg.fromUser, msg.text]);

		if (!msg.previous) break;
		head = msg.previous;
	}

	messages.reverse();
	return messages;
}

export function parseDateDMY(raw: string): [string, Date] | [null, null] {
	const [d, m, y] = raw.split(".").map(v => v.trim());
	const dp = parseInt(d);
	const mp = parseInt(m);
	const yp = parseInt(y);
	if (isNaN(dp) || isNaN(mp)) {
		return [null, null];
	}
	const date = new Date(
		isNaN(yp) ? new Date().getFullYear() : yp,
		mp - 1,
		dp
	);
	// @ts-ignore
	if (isNaN(date)) {
		return [null, null];
	}

	return [ dateToDMY(date), date ];
}

export function dateToDMY(date: Date) {
	return `${date.getDate()}.${date.getMonth() + 1}.${date.getFullYear()}`;
}
