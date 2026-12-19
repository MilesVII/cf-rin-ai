import type { SayInputPayload } from "./rin-model";
import { AIConversations } from "./utils";
import type { WeatherSubscriber } from "./weather";


type AppealedCommand = {
	triggers: string[],
	command: string,
	protected?: boolean,
	description?: string,
	responses?: string[]
};

type AutoResponse = {
	triggers: string[],
	responses: SayInputPayload[],
};

type POTDGame = {
	loaders: SayInputPayload[][],
	members: string[][]
};

type TarotCard = {
	name: string,
	card: string,
	description: string,
	ru: {
		name: string,
		description: string
	}
};

type InlineConfig = {
	icon: string,
	caption: string,
	lines: string[]
};

export type StorageSchema = {
	fortunes: string[],
	config: {
		appeals: string[],
		appealedCommands: AppealedCommand[],
		appealsTemplate: string,
		commandHelpTemplate: string,
		responseTemplate: string,
		autoResponse: AutoResponse[],
		auxTriggers: Record<string, string[]>,
		wats: SayInputPayload[],
		ahs: SayInputPayload[],
		blush: {
			chance: number,
			says: SayInputPayload[]
		},
		masters: string[],
		me: string,
		potd: POTDGame,
		protectedCommandFailResponse: SayInputPayload[],
		inline: InlineConfig[],
		// legacy [chat, open-meteo location query] tuples are still accepted
		weather: (WeatherSubscriber | [user: string, location: string])[]
	},
	state: {
		drafted: boolean
	},
	ai: {
		models: string[],
		systemPrompt: string,
		tarotPrompt: string,
		tarotPromptTemplate: string
	},
	aiConversations?: AIConversations,
	tarot: TarotCard[],
}

export type Storage = {
	get: <T extends keyof StorageSchema>(key: T) => Promise<StorageSchema[T]>,
	set: <T extends keyof StorageSchema>(key: T, value: StorageSchema[T]) => Promise<void>
};