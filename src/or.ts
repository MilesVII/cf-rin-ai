import { Ask } from "./types"

export const ask: Ask = async (key, dialog, systemPrompt, models, maxTokens = 3200, reasoningEffort) => {
	const messages = [
		systemPrompt ? {
			role: "system",
			content: systemPrompt
		} : null,
		...dialog.map(
			([fromUser, text, image]) => ({
				role: fromUser ? "user" : "assistant",
				content: [
					{
						type: "text",
						text: text,
					},
					image ? {
						type: "image_url",
						image_url: {
							url: image,
						},
					} : null,
				].filter(v => v)
			})
		)
	].filter(v => v);

	const response = await fetch(
		"https://openrouter.ai/api/v1/chat/completions",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Authorization": `Bearer ${key}`
			},
			body: JSON.stringify({
				models: models ?? ["google/gemini-2.0-flash-exp:free"],
				messages,
				// "none" is not accepted by every model, so callers opt in per call
				...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
				max_tokens: maxTokens
			})
		}
	);

	if (response.ok) {
		const yapping: any = await response.json();
		const choice = yapping.choices?.[0];
		const answer = choice?.message?.content as string | undefined;
		if (!answer?.trim()) {
			console.error("empty LLM response", JSON.stringify(yapping));
			return {
				success: false,
				code: response.status,
				message: yapping.error?.message ?? [
					`empty answer (finish reason: ${choice?.finish_reason ?? "none"}`,
					yapping.model ? `, model ${yapping.model}` : "",
					yapping.usage?.completion_tokens_details?.reasoning_tokens
						? `, ${yapping.usage.completion_tokens_details.reasoning_tokens} reasoning tokens` : "",
					")"
				].join("")
			};
		}
		return {
			success: true,
			tokenUsage: yapping.usage?.total_tokens ?? 0,
			answer,
			messages
		};
	} else {
		const error = await response.text();
		console.error(error);
		return {
			success: false,
			code: response.status,
			message: error
		};
	}
}
