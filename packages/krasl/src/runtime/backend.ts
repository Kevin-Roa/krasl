import type { ModuleCtx, RuntimeApi } from './core.js';

export interface Block {
  l: string;
  c: string;
  m: string;
  i: string[];
  o: string[];
  ln: number;
  e?: 1;
  p?: boolean;
  be?: Backend;
}

export interface BlockResult { r: unknown; o?: Record<string, unknown> }
export type ImportNames = [name: string, alias: string][];
export type Keywords = Record<string, unknown>;
export type BackendFactory = (runtime: RuntimeApi) => Backend;
export type ReadyHook = (runtime: RuntimeApi, mod?: ModuleCtx) => void | Promise<void>;

export interface Backend {
  readonly lang: string;
  prepare?(mod: ModuleCtx): Promise<void>;
  exec(mod: ModuleCtx, index: number, values: unknown[]): unknown;
  use(mod: ModuleCtx, spec: string, alias: string | null, names: ImportNames | null): unknown;
  evalSource(mod: ModuleCtx, code: string): unknown;
}

export interface Reference { id: number }
export interface ForeignReference extends Reference {
  lang: string;
  type: string;
  callable: boolean;
  kind?: string;
  backend: ReferenceBackend;
}

export interface ReferenceBackend {
  getitem(ref: Reference, key: unknown): unknown;
  setitem(ref: Reference, key: unknown, value: unknown): void;
  call(ref: Reference, args: unknown[], kwargs: Keywords | null): unknown;
  str(ref: Reference): string;
  repr(ref: Reference): string;
  dir(ref: Reference): string[];
  len(ref: Reference): number;
  tojs(ref: Reference): unknown;
  eq?(a: unknown, b: unknown): boolean;
  truthy?(ref: Reference): boolean;
  contains?(ref: Reference, value: unknown): boolean;
  isinstance?(value: unknown, type: unknown): boolean;
  binop?(op: string, a: unknown, b: unknown): unknown;
  unop?(op: string, value: unknown): unknown;
}
