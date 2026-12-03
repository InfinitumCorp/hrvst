export type ChatMessage = { role: string; content: string };
export type GoogleChat = (messages: ChatMessage[], opts?: { signal?: AbortSignal; tier?: "smart" | "fast"; maxTokens?: number; temperature?: number }) => Promise<string>;
export declare const GOOGLE_BASE: string;
export declare const STATIC_FALLBACK: string[];
export declare class GoogleAiError extends Error { readonly status: number; constructor(message: string, status: number); }
export declare function rankModels(ids: string[]): { smart: string[]; fast: string[] };
export declare function stripThought(text: string): string;
export declare function createGoogleChat(o: { apiKey: string; fetch?: typeof fetch; now?: () => number; timeoutMs?: number; smartModel?: string; fastModel?: string; modelsJson?: string[]; base?: string }): GoogleChat;
export declare function googleChatFromEnv(env?: Record<string, string | undefined>, o?: { fetch?: typeof fetch; now?: () => number }): GoogleChat | null;
export declare function googleFirst(env: Record<string, string | undefined>, fallbacks?: Array<GoogleChat | ((m: ChatMessage[], o?: any) => Promise<string>) | null>, o?: { fetch?: typeof fetch; now?: () => number }): GoogleChat | null;
