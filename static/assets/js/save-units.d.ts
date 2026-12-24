// Types for the shared save helpers so the server (src/saves.ts) can import them.
export interface SaveRecord { key: unknown; value: unknown }
export interface SaveStore { name: string; keyPath: string | string[] | null; autoIncrement: boolean; indexes: unknown[]; records: SaveRecord[] }
export interface SaveDatabase { name: string; version: number; stores: SaveStore[] }
export interface SaveData { localStorage: Record<string, string>; cookies: Record<string, string>; databases: SaveDatabase[] }
export interface SaveUnit {
    id: string; kind: "ls" | "ck" | "db"; name: string; size: number; hash: string;
    db?: string; store?: string; group?: string; records?: number; shared?: boolean;
}
export function isGameStorageKey(key: string): boolean;
export function holdsEmulatorDownloads(input: unknown): boolean;
export function emptyData(): SaveData;
export function cleanData(input: unknown): SaveData;
export function isEmptyData(data: SaveData | null | undefined): boolean;
export function stableStringify(value: unknown): string;
export function hashString(text: string): string;
export function hashData(data: SaveData): string;
export function dataSize(data: SaveData): number;
export function unitId(kind: string, ...parts: string[]): string;
export function listUnits(data: SaveData): SaveUnit[];
export function pickUnits(data: SaveData, ids: Iterable<string>): SaveData;
export function omitUnits(data: SaveData, ids: Iterable<string>): SaveData;
export function mergeData(base: SaveData, extra: SaveData): SaveData;
export function groupData(data: SaveData, ownerOf: (unit: SaveUnit) => string | null | undefined): Map<string, SaveData>;
export function buildMatcher(catalog: Record<string, string>): (text: string) => string | null;
export function guessGame(unit: SaveUnit, matcher: (text: string) => string | null): string | null;
export function describeUnit(unit: SaveUnit): string;
