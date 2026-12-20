import { encode } from "uint8-to-base64";
import { digest, fetchForecast, plainReport, PressureUnit } from "./meteo";
import { ask } from "./or";
import type { ReasoningEffort } from "./types";
import { splitText, TG_TEXT_LIMIT, tgReport } from "./utils";

export type WeatherSubscriber = {
	// telegram chat to send the forecast to
	chat: string,
	// human readable place name, helps the LLM with regional context
	name?: string,
	latitude: number,
	longitude: number,
	// IANA timezone, e.g. "Asia/Vladivostok"
	timezone: string,
	// free-form notes about the reader appended to the system prompt:
	// language, what they are sensitive to, tone, etc.
	prompt?: string,
	// default "mmHg"
	pressureUnit?: PressureUnit,
	// openrouter models, tried in order; default DEFAULT_MODELS
	models?: string[],
	// default "low": hidden reasoning counts against the output token limit
	reasoningEffort?: ReasoningEffort,
	// open-meteo weather model; default ecmwf_ifs025
	meteoModel?: string,
	// optional image (e.g. a synoptic chart) shown to the LLM as extra context;
	// the LLM gets told the numbers take precedence over it
	mapImageUrl?: string
};

const DEFAULT_MODELS = ["deepseek/deepseek-v4.1-flash", "anthropic/claude-haiku-5.5"];

// the answer itself is a few hundred tokens; the rest is headroom for reasoning
const MAX_TOKENS = 4000;

const SYSTEM_PROMPT = `You write a short daily weather heads-up that a Telegram bot sends to one person.
You get a digest of the 7-day forecast for their place, already analyzed by code: pressure tendencies, pressure systems passing over (with the side they come from), air mass changes (front-like), daily extremes and a 6-hourly timeline.

The reader is meteosensitive: fast or large pressure swings and front passages matter to them most (headaches, migraines, joint pain, fatigue). Big temperature swings, strong wind or gusts, hard frost or heat, heavy rain or snow, freezing rain and storms are worth mentioning too.

How to write:
- Plain text only: no markdown, no tables, no headers. A few emoji are fine.
- Start with the single most important thing in the next ~3 days, with rough timing ("tomorrow evening", "in ~2 days, Tue night") and direction when the digest supports it ("a low coming in from the SW").
- Then up to 3-4 short lines starting with "• " for the rest of the week, only for notable things. Skip unremarkable days entirely.
- If the whole week is calm, say so in one or two sentences.
- Numbers sparingly: pressure change in the digest's unit, wind in km/h, temperature in °C.
- Rely on the thresholds in the digest to judge what is noticeable for a meteosensitive person; do not alarm over small changes.
- Air mass changes and pressure system directions are heuristics: phrase them as likely, not certain. Never invent phenomena the digest does not support.
- Keep it under ~700 characters unless the week is truly eventful.
- Write in English unless the notes about the reader say otherwise.

If the previous briefing is given (your last message and the outlook it was based on):
- Use it for continuity. When something you warned about shifted, weakened, intensified or was called off, say so briefly ("the low I mentioned is now expected a day later", "the pressure swing looks milder than yesterday's forecast").
- Things that are still on track get a short "still on track", not a full repeat.
- Do not mention the previous briefing when nothing meaningful changed, and do not compare past events that are no longer in the outlook.`;

// how long a previous briefing stays relevant as context
const PREVIOUS_TTL_SECONDS = 3 * 24 * 3600;

type PreviousBriefing = {
	// local time label of the run, e.g. "Sat 19.12 14:00"
	at: string,
	outlook: string,
	message: string
};

const previousKey = (sub: WeatherSubscriber) =>
	`weather-previous:${sub.chat}:${sub.latitude},${sub.longitude}`;

async function loadPrevious(kv: KVNamespace, sub: WeatherSubscriber) {
	try {
		return await kv.get<PreviousBriefing>(previousKey(sub), "json");
	} catch (e) {
		console.error(`previous weather for ${sub.chat} unreadable`, e);
		return null;
	}
}

// accepts the legacy [chat, "latitude=..&longitude=..&timezone=.."] entries too
export function normalizeSubscriber(raw: WeatherSubscriber | [string, string]): WeatherSubscriber | null {
	if (!Array.isArray(raw)) return raw;
	const [chat, query] = raw;
	const params = new URLSearchParams(query);
	const latitude = parseFloat(params.get("latitude") ?? "");
	const longitude = parseFloat(params.get("longitude") ?? "");
	if (isNaN(latitude) || isNaN(longitude)) return null;
	return { chat, latitude, longitude, timezone: params.get("timezone") ?? "auto" };
}

async function fetchImage(url: string) {
	try {
		const response = await fetch(url);
		const type = response.headers.get("content-type") ?? "";
		if (!response.ok || !type.startsWith("image/")) {
			console.error(`weather map ${url}: ${response.status} ${type}`);
			return undefined;
		}
		return `data:${type};base64,${encode(await response.bytes())}`;
	} catch (e) {
		console.error(`weather map ${url}`, e);
		return undefined;
	}
}

// openrouter errors come as raw JSON bodies; dig out the readable part
function failureReason(code: number, raw: string) {
	let text = raw;
	try {
		const parsed = JSON.parse(raw);
		const error = parsed?.error;
		const provider = error?.metadata?.provider_name;
		const detail = error?.metadata?.raw;
		text = [
			error?.message ?? raw,
			provider ? `provider ${provider}` : "",
			typeof detail === "string" ? detail : ""
		].filter(Boolean).join("; ");
	} catch {}
	text = text.replace(/\s+/g, " ").trim();
	if (text.length > 300) text = text.slice(0, 300) + "…";
	// 200: the request went through but the answer was empty; 0: no response at all
	return code === 200 || code === 0 ? text : `HTTP ${code}: ${text}`;
}

async function send(text: string, tgToken: string, chat: string) {
	for (const part of splitText(text, TG_TEXT_LIMIT)) await tgReport(part, tgToken, chat);
}

// resolves to whether a forecast was sent
export async function weather(sub: WeatherSubscriber, tgToken: string, orKey: string, kv: KVNamespace): Promise<boolean> {
	const unit = sub.pressureUnit ?? "mmHg";
	let report;
	try {
		const forecast = await fetchForecast(sub, sub.meteoModel);
		report = digest(forecast, unit);
	} catch (e) {
		console.error(`weather for ${sub.chat} failed`, e);
		return false;
	}

	const [image, previous] = await Promise.all([
		sub.mapImageUrl ? fetchImage(sub.mapImageUrl) : undefined,
		loadPrevious(kv, sub)
	]);
	const place = sub.name
		? `${sub.name} (${sub.latitude}, ${sub.longitude})`
		: `${sub.latitude}, ${sub.longitude}`;
	const userText = [
		`Place: ${place}, timezone ${sub.timezone}.`,
		image ? "Attached is a weather map for extra context; if it disagrees with the digest or is hard to read, trust the digest." : "",
		"",
		report.text,
		...(previous ? [
			"",
			"=== PREVIOUS BRIEFING (for continuity only; the digest above is current) ===",
			`Made at local time ${previous.at}. Outlook it was based on:`,
			previous.outlook,
			"",
			"Your message back then:",
			previous.message
		] : [])
	].filter((l, i) => l || i > 1).join("\n");
	const system = sub.prompt
		? `${SYSTEM_PROMPT}\n\nNotes about the reader:\n${sub.prompt}`
		: SYSTEM_PROMPT;

	const result = await ask(
		orKey,
		[[true, userText, image]],
		system,
		sub.models ?? DEFAULT_MODELS,
		MAX_TOKENS,
		sub.reasoningEffort ?? "low"
	).catch((e: unknown) => ({
		success: false as const,
		code: 0,
		message: `request failed: ${e instanceof Error ? e.message : String(e)}`
	}));

	let message: string;
	let note = "";
	if (result.success) {
		message = result.answer.trim();
	} else {
		console.error(`weather LLM for ${sub.chat} failed`, result.code, result.message);
		message = plainReport(report);
		note = `\n\n⚠️ plain summary: the LLM briefing failed (${failureReason(result.code, result.message)})`;
	}
	// the note is not stored as part of the previous briefing
	await send(message + note, tgToken, sub.chat);

	const current: PreviousBriefing = { at: report.now, outlook: report.outlook, message };
	try {
		await kv.put(previousKey(sub), JSON.stringify(current), { expirationTtl: PREVIOUS_TTL_SECONDS });
	} catch (e) {
		console.error(`saving weather for ${sub.chat} failed`, e);
	}
	return true;
}
