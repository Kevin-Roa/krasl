import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { compileOptions, loadConfig } from '@krasl/krasl/config';
import type { CompileOptions } from '@krasl/krasl/compiler';
import type { LanguagePlugin, LanguageRegistry } from '@krasl/krasl/language';
import { findConfigFile } from 'krasl-config-loader';

export interface EditorLanguage { id: string; languageId: string; ext: string }

const builtinFormats: EditorLanguage[] = [
  { id: 'css', languageId: 'css', ext: '.css' },
  { id: 'scss', languageId: 'scss', ext: '.scss' },
  { id: 'html', languageId: 'html', ext: '.html' },
  { id: 'json', languageId: 'json', ext: '.json' },
  { id: 'yaml', languageId: 'yaml', ext: '.yaml' },
  { id: 'toml', languageId: 'toml', ext: '.toml' },
  { id: 'md', languageId: 'markdown', ext: '.md' },
  { id: 'mdx', languageId: 'mdx', ext: '.mdx' },
  { id: 'svg', languageId: 'xml', ext: '.svg' },
];
export const builtinTags = new Map(builtinFormats.map(format => [format.id, format]));
builtinTags.set('yml', builtinTags.get('yaml')!);
builtinTags.set('markdown', builtinTags.get('md')!);

function configuredTags(plugins: readonly LanguagePlugin[]): ReadonlyMap<string, EditorLanguage> {
  const tags = new Map<string, EditorLanguage>();
  for (const plugin of plugins) {
    const known = builtinTags.get(plugin.id);
    const editor = plugin.editor;
    const languageId = editor && /^[\w+-]+$/.test(editor.languageId) && editor.languageId !== 'krasl' ? editor.languageId : known?.languageId ?? plugin.id;
    const ext = editor?.extension && /^\.[a-z0-9][a-z0-9._-]*$/i.test(editor.extension) ? editor.extension : known?.ext ?? `.${languageId}`;
    const language = { id: plugin.id, languageId, ext };
    for (const tag of [plugin.id, ...(plugin.aliases ?? [])]) tags.set(tag, language);
  }
  return tags;
}

function contains(root: string, file: string): boolean {
  const fromRoot = relative(root, file);
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep);
}

export interface ProjectLanguages {
  options?: CompileOptions;
  tags?: ReadonlyMap<string, EditorLanguage>;
  error?: string;
}

interface ConfigEntry { pending: Promise<ProjectLanguages | undefined>; project?: ProjectLanguages }

export class ProjectLanguagePlugins {
  private directories = new Map<string, string | null>();
  private configs = new Map<string, ConfigEntry>();
  private roots: string[] = [];
  private trusted = false;
  generation = 0;

  reset(roots: string[], trusted: boolean): void {
    this.roots = trusted ? roots.flatMap(root => {
      try { return [realpathSync(root)]; } catch { return []; }
    }).sort((a, b) => b.length - a.length) : [];
    this.trusted = trusted;
    this.invalidate();
  }

  invalidate(): void {
    this.generation++;
    this.directories.clear();
    this.configs.clear();
  }

  current(file: string | null): ProjectLanguages | undefined {
    const config = this.configFile(file);
    return config ? this.configs.get(config)?.project : undefined;
  }

  registry(file: string | null): LanguageRegistry | undefined {
    return this.current(file)?.options?.languageRegistry;
  }

  async prepare(file: string | null): Promise<ProjectLanguages | undefined> {
    const config = this.configFile(file);
    if (!config) return undefined;
    const hit = this.configs.get(config);
    if (hit) return hit.pending;
    const entry: ConfigEntry = { pending: this.load(config).then(project => {
      if (this.configs.get(config) !== entry) return undefined;
      entry.project = project;
      return project;
    }) };
    this.configs.set(config, entry);
    return entry.pending;
  }

  private configFile(file: string | null): string | null {
    if (!file || !this.trusted || !this.roots.length) return null;
    const dir = dirname(file);
    const hit = this.directories.get(dir);
    if (hit !== undefined) return hit;
    let config: string | null = null;
    try {
      const actual = realpathSync(dir);
      const root = this.roots.find(folder => contains(folder, actual));
      if (root) {
        const found = findConfigFile(actual, { stopAt: root, useEnv: false, warn: () => {} });
        const resolved = found && realpathSync(found.file);
        if (resolved && contains(root, resolved)) config = resolved;
      }
    } catch { /* directory or config was removed */ }
    this.directories.set(dir, config);
    return config;
  }

  private async load(file: string): Promise<ProjectLanguages> {
    try {
      const { config } = await loadConfig({ configFile: file });
      return { options: compileOptions(config), tags: config.languagePlugins && configuredTags(config.languagePlugins) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
