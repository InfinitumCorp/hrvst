// Types for read-capped.mjs (bounded reads of fetch Response bodies).
export declare const MAX_REPLY_BYTES: number;
export declare const MAX_ERROR_BYTES: number;
export declare function readBytesCapped(res: Partial<Response>, max?: number): Promise<Uint8Array | null>;
export declare function readJsonCapped(res: Partial<Response>, max?: number): Promise<unknown>;
export declare function readTextCapped(res: Partial<Response>, max?: number): Promise<string>;
