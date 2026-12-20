import { KyselyDB } from "./db";
import { RinMessage } from "./rin-model";
import { Storage } from "./storage";

type AskResult = {
	success: true,
	answer: string,
	messages: any,
	tokenUsage: number
} | {
	success: false;
	code: number;
	message: string;
};

type ChainLink = [user: boolean, text: string, image?: string];
export type Ask = (
	key: string,
	dialog: ChainLink[],
	systemPrompt: string | null,
	models: string[],
	maxTokens?: number,
	// openrouter's unified reasoning control; omitted = model default
	reasoningEffort?: ReasoningEffort
) => Promise<AskResult>;

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type Rinputs = {
	message: RinMessage,
	tgToken: string,
	storage: Storage,
	aiKey: string,
	dbConnector: () => KyselyDB
}
