export type WorkerCommand =
  | { type: 'spawn'; lang: string; cmd: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }
  | { type: 'send'; lang: string; data: string }
  | { type: 'kill'; lang: string };

export type WorkerMessage =
  | { type: 'ready'; lang: string; pid?: number }
  | { type: 'error'; lang: string; message: string }
  | { type: 'line'; lang: string; data: string }
  | { type: 'exit'; lang: string; code: number | null; signal: NodeJS.Signals | null };
