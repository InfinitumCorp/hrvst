import type { ChatMessage, GoogleChat } from "./google.mjs";
export type ProviderEntry = { name: string; kind: "openai" | "anthropic" | "gemini"; baseUrl?: string; apiKeyEnv?: string; smart: string[] | "auto"; fast: string[] | "auto"; priority: number; headers: Record<string, string>; enabled: boolean };
export declare class ProviderError extends Error { readonly status: number; constructor(message: string, status: number); }
export declare function validateEntry(e: unknown): ProviderEntry;
export declare function parseProviders(env?: Record<string, string | undefined>, o?: { readFile?: (p: string) => string }): { entries: ProviderEntry[]; warnings: string[] };
// Fallbacks come from other modules (search, openclaw) whose message types differ slightly, so accept any chat-shaped function.
type Fb = GoogleChat | ((m: any[], o?: any) => Promise<string>) | null;
type Opts = { fetch?: typeof fetch; now?: () => number; warn?: (m: string) => void; readFile?: (p: string) => string };
export declare function buildProviders(env: Record<string, string | undefined>, fallbacks?: Fb[], o?: Opts): Array<{ name: string; priority: number; chat: GoogleChat }>;
export declare function aiChain(env: Record<string, string | undefined>, fallbacks?: Fb[], o?: Opts): GoogleChat | null;
