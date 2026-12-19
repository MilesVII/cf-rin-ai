import { connectDB, createConnector } from "./db";
import { emo } from "./emo";
import { add, removeFew } from "./reminders";
import { processRinMessage } from "./rin-model";
import { Storage, StorageSchema } from "./storage";
import { parseTgUpdate, processInlineQuery } from "./tg";
import { Rinputs } from "./types";
import { dateToDMY, nothrowParse, parseDateDMY, tg, tgReport } from "./utils";
import { normalizeSubscriber, weather } from "./weather";

const REMINDER_BUTTON_1DAY = "REM-PP-1DAY";
const REMINDER_BUTTON_WEEK = "REM-PP-WEEK";
const FORCE_CRON_COMMAND = "/cron";

export default {
	async scheduled(controller, env, ctx) {
		ctx.waitUntil(runCron(env));
	},

	async fetch(request, env, ctx): Promise<Response> {
		// telegram sends the secret_token passed to setWebhook in this header;
		// webhook registration requests must carry it as well
		if (!env.TG_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TG_SECRET) {
			return new Response(null, { status: 401 });
		}

		const newWebhook = request.headers.get("x-set-tg-webhook");
		if (newWebhook) {
			return registerTgWebhook(newWebhook, env.TG_TOKEN, env.TG_SECRET);
		}
		
		const messageRaw = request.headers.get("Content-Type") === "application/json"
			? JSON.stringify(await request.json())
			: await request.text();

		const storageInstance = storage(env.RIN_STATE);
		const parsed = parseTgUpdate(messageRaw, env.TG_ME);

		const rinputs: Rinputs = {
			aiKey: env.OR_KEY,
			message: parsed,
			storage: storageInstance,
			tgToken: env.TG_TOKEN,
			dbConnector: createConnector(env.rin_d1)
		};

		if (parsed) {
			ctx.waitUntil(route(parsed, env, rinputs));
		}

		return new Response();
	},
} satisfies ExportedHandler<Env>;

// the scheduled job; also runs on FORCE_CRON_COMMAND from TG_ME
async function runCron(env: Env) {
	const storageInstance = storage(env.RIN_STATE);
	const config = await storageInstance.get("config");
	// settled, so one failing subscriber neither breaks the others nor the reminders
	const weatherRun = Promise.allSettled(config.weather
		.map(normalizeSubscriber)
		.flatMap(sub => sub ? [weather(sub, env.TG_TOKEN, env.OR_KEY, env.RIN_STATE)] : []));

	const db = connectDB(env.rin_d1);
	const reminders = await db
		.selectFrom("reminders")
		.selectAll()
		.execute();

	const filtered = reminders.filter(r => {
		const [, date] = parseDateDMY(r.at);
		if (!date) console.error(`reminder #${r.id} has malformed date "${r.at}"`);
		return date && date.getTime() <= Date.now();
	});

	const sent: number[] = [];
	for (const reminder of filtered) {
		const response = await tg("sendMessage", {
			chat_id: reminder.chat,
			text: `REMINDER\n${reminder.message}`,
			reply_markup: {
				inline_keyboard: [
					[{ text: "remind tomorrow",     callback_data: REMINDER_BUTTON_1DAY }],
					[{ text: "remind a week later", callback_data: REMINDER_BUTTON_WEEK }]
				]
			}
		}, env.TG_TOKEN);
		// failed ones stay in the db and are retried on the next run
		if (response.ok) sent.push(reminder.id);
	}
	if (sent.length > 0) await removeFew(db, sent);

	const weatherResults = await weatherRun;
	for (const r of weatherResults) if (r.status === "rejected") console.error("weather run failed", r.reason);
	return {
		weatherSent: weatherResults.filter(r => r.status === "fulfilled" && r.value).length,
		weatherTotal: config.weather.length,
		remindersSent: sent.length,
		remindersDue: filtered.length
	};
}

async function forceCron(env: Env, chat: number) {
	try {
		const r = await runCron(env);
		await tgReport(
			`cron run finished\nweather: ${r.weatherSent}/${r.weatherTotal} sent\nreminders: ${r.remindersSent}/${r.remindersDue} due sent`,
			env.TG_TOKEN,
			chat
		);
	} catch (e) {
		console.error("forced cron run failed", e);
		await tgReport(`cron run failed: ${e instanceof Error ? e.message : String(e)}`, env.TG_TOKEN, chat);
	}
}

async function route(parsed: any, env: Env, rinputs: Rinputs) {
	if (parsed?.iq) {
		const config = await rinputs.storage.get("config");
		await processInlineQuery(parsed.id, env.TG_ME, env.TG_TOKEN, config.inline);
		return;
	}

	if (parsed?.cbq) {
		// answer right away so the button stops spinning even for unknown data
		await tg("answerCallbackQuery", {
			callback_query_id: parsed.id
		}, env.TG_TOKEN);

		const offsetDays = {
			[REMINDER_BUTTON_1DAY]: 1,
			[REMINDER_BUTTON_WEEK]: 7
		}[parsed.data as string];
		const DAY_MS = 24 * 60 * 60 * 1000;
		if (!offsetDays) return;

		const db = connectDB(env.rin_d1);
		const message = (parsed.message.text as string)
			.split("\n")
			.slice(1)
			.join("\n");
		const at = new Date(Date.now() + DAY_MS * offsetDays);

		await add(db, parsed.message.chat.id, dateToDMY(at), message);

		await tgReport(
			`reminder is set at ${at.toLocaleDateString("ru")}`,
			env.TG_TOKEN,
			parsed.message.chat.id
		);

		return;
	}

	// checks the raw sender: parsed.origin.sender falls back to TG_ME when `from` is missing
	if (
		parsed.personal &&
		String(parsed.raw.message?.from?.id) === env.TG_ME &&
		parsed.origin.text.split(/[\s@]/)[0] === FORCE_CRON_COMMAND
	) {
		await forceCron(env, parsed.raw.message.chat.id);
		return;
	}

	if (
		parsed.personal &&
		parsed.raw.message?.chat?.id && 
		parsed.raw.message?.sticker?.file_id
	) {
		await emo(
			parsed.raw.message.sticker.file_id,
			parsed.raw.message.sticker.file_size ?? 0,
			parsed.raw.message.chat.id,
			env.TG_TOKEN,
			env.OR_KEY
		)
		return;
	}
	
	await processRinMessage(rinputs);
}

async function registerTgWebhook(url: string, tgToken: string, secret: string) {
	console.log(`setting webhook to ${url}`);

	return await tg("setWebhook", {
		url,
		secret_token: secret,
		allowed_updates: ["message", "inline_query", "callback_query"]
	}, tgToken);
}

function storage(kv: KVNamespace): Storage {
	return {
		get: async <T extends keyof StorageSchema>(key: T) => {
			const rawValue = await kv.get(key) ?? "";
			return nothrowParse(rawValue) as Promise<StorageSchema[T]>
		},
		set: <T extends keyof StorageSchema>(key: T, value: StorageSchema[T]) =>
			kv.put(key, JSON.stringify(value))
	}
};
