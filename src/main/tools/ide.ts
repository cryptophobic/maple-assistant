import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { defineTool, type Tool } from '../brain/ports.ts';
import { best, closest, rank } from './fuzzy.ts';
import { run } from './macos.ts';
import { McpClient } from './mcp-client.ts';

/** One JetBrains IDE: its app name, its MCP endpoint, and the folder its projects live in. */
export interface IdeConfig {
  name: string;
  mcpUrl: string;
  projectsDir: string;
}

export const DEFAULT_IDES: IdeConfig[] = [
  { name: 'WebStorm', mcpUrl: 'http://127.0.0.1:64542/stream', projectsDir: join(homedir(), 'WebstormProjects') },
  { name: 'PyCharm', mcpUrl: 'http://127.0.0.1:64462/stream', projectsDir: join(homedir(), 'PycharmProjects') },
  { name: 'Rider', mcpUrl: 'http://127.0.0.1:64482/stream', projectsDir: join(homedir(), 'RiderProjects') },
];

interface OpenProject {
  ide: Ide;
  path: string;
}

class Ide {
  readonly config: IdeConfig;
  private readonly client: McpClient;
  /** The IDE's name for the project argument: `projectPath`, but `rootFolder` in Rider. */
  private projectParam = 'projectPath';

  constructor(config: IdeConfig) {
    this.config = config;
    this.client = new McpClient(config.mcpUrl);
  }

  /**
   * Projects open in this IDE; empty when it is not running. There is no tool
   * for this: a call without a project is refused, and the refusal lists them.
   */
  async openProjects(): Promise<string[]> {
    let text: string;
    try {
      ({ text } = await this.client.callTool('get_all_open_file_paths', {}));
    } catch {
      return [];
    }
    this.projectParam = /via `(\w+)` parameter/.exec(text)?.[1] ?? this.projectParam;
    const listed = /Currently open projects: (\{.*\})/s.exec(text)?.[1];
    if (!listed) return [];
    try {
      return (JSON.parse(listed) as { projects: Array<{ path: string }> }).projects.map((p) => p.path);
    } catch {
      return [];
    }
  }

  /** Calls an IDE tool for one project and returns its structured result (undefined for a bare "[success]"). */
  async call<T>(tool: string, project: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.client.callTool(tool, { ...args, [this.projectParam]: project });
    if (result.isError) throw new Error(result.text.slice(0, 300));
    return result.structured as T;
  }
}

interface GitRepo {
  currentBranch?: string;
  isClean: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
}

// Spoken aloud, so a status report names a handful of files, not thirty.
const MAX_FILES_LISTED = 6;

/** Editor tabs as a short spoken list. Tabs that are not files (a terminal) have no extension and are skipped. */
function listFiles(paths: string[]): string {
  const names = paths.map((p) => basename(p)).filter((n) => /\.\w{1,8}$/.test(n));
  if (names.length === 0) return 'none';
  const shown = names.slice(0, MAX_FILES_LISTED).join(', ');
  return names.length > MAX_FILES_LISTED ? `${shown} and ${names.length - MAX_FILES_LISTED} more` : shown;
}

/**
 * How much of a file the model is given. The context is 16k tokens and a tool
 * result stays in the history for the rest of the conversation, so this is
 * about 2k tokens: room for a few files, not for one whole large one.
 */
const MAX_FILE_CHARS = 8_000;

/** Files whose content must not be read into the conversation or spoken into the room. */
const SECRET_FILE = /^\.env(\..+)?$|\.(pem|key|p12|pfx|keystore)$|^id_(rsa|ed25519|ecdsa)|credentials|secrets?\b|token/i;

const SPOKEN_FILE_TYPES = new Set(['file', 'markdown', 'md', 'typescript', 'javascript', 'python', 'json', 'text']);

const IDE_PARAM = (ides: Ide[]) => ({
  type: 'string',
  enum: ides.map((i) => i.config.name),
  description: 'Optional: which IDE. Leave it out unless the user named one.',
});

export function ideTools(configs: IdeConfig[] = DEFAULT_IDES): Tool[] {
  const ides = configs.map((c) => new Ide(c));

  /** Every project open in the named IDE, or in all of them. */
  async function openProjects(ideName: unknown): Promise<OpenProject[]> {
    const wanted = typeof ideName === 'string' && ideName ? best(ideName, ides, (i) => i.config.name) : undefined;
    const lists = await Promise.all(
      (wanted ? [wanted] : ides).map(async (ide) => (await ide.openProjects()).map((path) => ({ ide, path }))),
    );
    return lists.flat();
  }

  const NO_PROJECT = 'ERROR: no project is open in a JetBrains IDE. Open one first with ide_open_project.';
  const label = (p: OpenProject) => `${basename(p.path)} in ${p.ide.config.name}`;

  /**
   * The one file the user means, in the projects open now — or the text to give
   * the model instead (nothing found; several candidates to ask about).
   */
  async function findFile(file: unknown, ide: unknown): Promise<{ project: OpenProject; filePath: string } | string> {
    let wanted = String(file ?? '').trim();
    const projects = await openProjects(ide);
    if (projects.length === 0) return NO_PROJECT;
    // Speech gives words, not a path: "voice session" should find voice-session.ts.
    const words = wanted.replace(/\.[a-z0-9]+$/i, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    // "characters markdown file": the spoken file type is not part of the name.
    while (words.length > 1 && SPOKEN_FILE_TYPES.has(words.at(-1)!.toLowerCase())) words.pop();
    const asked = wanted;
    const search = async (glob: string) =>
      (
        await Promise.all(
          projects.map(async (project) => {
            const { items } = await project.ide
              .call<{ items: Array<{ filePath: string }> }>('search_file', project.path, { q: glob, limit: 20 })
              .catch(() => ({ items: [] }));
            return items.map((i) => ({ project, filePath: i.filePath }));
          }),
        )
      ).flat();
    let found = await search(`*${words.join('*')}*`);
    // "game system lore characters" names the folders first: the leading words are
    // the path, so drop them one by one until a file name matches, then keep the
    // files whose path has the dropped words.
    for (let skip = 1; found.length === 0 && skip < words.length; skip++) {
      const inPath = (f: { filePath: string }) => {
        const path = f.filePath.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        return words.slice(0, skip).every((w) => path.includes(w.toLowerCase()));
      };
      const byName = await search(`*${words.slice(skip).join('*')}*`);
      found = byName.some(inPath) ? byName.filter(inPath) : byName;
      wanted = words.slice(skip).join(' ');
    }
    if (found.length === 0) return `ERROR: no file matching "${asked}" in ${projects.map(label).join(', ')}.`;
    const ranked = rank(wanted, found, (f) => basename(f.filePath));
    // Several equally good names (voice-session.ts and its test): the model should ask, not guess —
    // unless exactly one of them is open in an editor tab, which is the one being talked about.
    const tied = ranked.length ? ranked.filter((m) => m.score === ranked[0]!.score).map((m) => m.item) : found;
    if (tied.length === 1) return tied[0]!;
    const open = await Promise.all(
      projects.map(async (project) => {
        const tabs = await project.ide.call<{ openFiles: string[] }>('get_all_open_file_paths', project.path).catch(() => null);
        return { project, tabs: tabs?.openFiles ?? [] };
      }),
    );
    const inTabs = tied.filter((f) =>
      open.some((o) => o.project === f.project && o.tabs.some((t) => t === f.filePath || t.endsWith(`/${f.filePath}`) || f.filePath.endsWith(`/${t}`))),
    );
    if (inTabs.length === 1) return inTabs[0]!;
    const options = tied.slice(0, 5).map((f) => f.filePath);
    return `Several files match "${wanted}": ${options.join(', ')}. Ask the user which one, then call again with the exact name.`;
  }

  /** The run configuration the user means, or the error text to give the model. */
  async function findConfiguration(configuration: unknown, ide: unknown): Promise<{ project: OpenProject; name: string } | string> {
    const wanted = String(configuration ?? '');
    const projects = await openProjects(ide);
    if (projects.length === 0) return NO_PROJECT;
    const configs = (
      await Promise.all(
        projects.map(async (project) => {
          const { configurations } = await project.ide
            .call<{ configurations: Array<{ name: string }> }>('get_run_configurations', project.path)
            .catch(() => ({ configurations: [] }));
          return configurations.map((c) => ({ project, name: c.name }));
        }),
      )
    ).flat();
    const chosen = best(wanted, configs, (c) => c.name);
    if (chosen) return chosen;
    return configs.length
      ? `ERROR: no run configuration called "${wanted}". There are: ${configs.map((c) => c.name).join(', ')}.`
      : `ERROR: ${projects.map(label).join(', ')} has no run configurations.`;
  }

  return [
    defineTool(
      'ide_open_project',
      'Open a code project in its JetBrains IDE (WebStorm, PyCharm or Rider) by project name.',
      { name: { type: 'string', description: 'Project folder name, e.g. "assistant"' }, ide: IDE_PARAM(ides) },
      ['name'],
      async ({ name, ide }) => {
        const wanted = String(name ?? '');
        const forced = typeof ide === 'string' && ide ? best(ide, ides, (i) => i.config.name) : undefined;
        const candidates = (
          await Promise.all(
            ides.map(async (owner) => {
              const entries = await readdir(owner.config.projectsDir, { withFileTypes: true }).catch(() => []);
              return entries
                .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
                .map((e) => ({ owner, name: e.name, path: join(owner.config.projectsDir, e.name) }));
            }),
          )
        ).flat();
        const project = best(wanted, candidates, (c) => c.name);
        if (!project) {
          return `ERROR: no project called "${wanted}". Closest: ${closest(wanted, candidates, (c) => c.name).join(', ')}.`;
        }
        const app = (forced ?? project.owner).config.name;
        await run('open', ['-a', app, project.path]);
        return `Opening the project ${project.name} in ${app}.`;
      },
    ),
    defineTool(
      'ide_open_file',
      'Open a file in the IDE editor by its name or part of its name. Searches the projects that are open now.',
      { file: { type: 'string', description: 'File name or part of it, e.g. "voice session"' }, ide: IDE_PARAM(ides) },
      ['file'],
      async ({ file, ide }) => {
        const top = await findFile(file, ide);
        if (typeof top === 'string') return top;
        await top.project.ide.call('open_file_in_editor', top.project.path, { filePath: top.filePath });
        await run('open', ['-a', top.project.ide.config.name]);
        return `Opened ${top.filePath} in ${label(top.project)}.`;
      },
    ),
    defineTool(
      'ide_read_file',
      'Read the text of a file from an open project, so you can summarize it, answer questions about it or give an opinion. The only way to know what a file contains.',
      { file: { type: 'string', description: 'File name or part of it, e.g. "characters"' }, ide: IDE_PARAM(ides) },
      ['file'],
      async ({ file, ide }) => {
        const top = await findFile(file, ide);
        if (typeof top === 'string') return top;
        if (SECRET_FILE.test(basename(top.filePath))) return `ERROR: ${basename(top.filePath)} holds secrets (keys, passwords). You do not read such files; say so.`;
        const path = isAbsolute(top.filePath) ? top.filePath : join(top.project.path, top.filePath);
        const text = await readFile(path, 'utf8').catch(() => null);
        if (text === null) return `ERROR: could not read ${top.filePath}.`;
        if (text.includes('\0')) return `ERROR: ${top.filePath} is not a text file.`;
        const cut = text.length > MAX_FILE_CHARS;
        const note = cut
          ? ` Only the first ${MAX_FILE_CHARS} of ${text.length} characters are below; tell the user you saw only the beginning.`
          : '';
        return `Contents of ${top.filePath} in ${label(top.project)}.${note} Do not read it aloud word for word; talk about it.\n\n${cut ? text.slice(0, MAX_FILE_CHARS) : text}`;
      },
    ),
    defineTool(
      'ide_run',
      'Start a run configuration of the open project in the IDE, by its name.',
      { configuration: { type: 'string', description: 'Run configuration name, e.g. "dev"' }, ide: IDE_PARAM(ides) },
      ['configuration'],
      async ({ configuration, ide }) => {
        const chosen = await findConfiguration(configuration, ide);
        if (typeof chosen === 'string') return chosen;
        await chosen.project.ide.call('execute_run_configuration', chosen.project.path, {
          configurationName: chosen.name,
          waitForExit: false,
        });
        return `Started "${chosen.name}" in ${label(chosen.project)}.`;
      },
      {
        // A run configuration is arbitrary code — a dev server, or a deploy or a migration.
        confirm: async ({ configuration, ide }) => {
          const chosen = await findConfiguration(configuration, ide);
          return typeof chosen === 'string' ? null : `start the run configuration "${chosen.name}" in ${label(chosen.project)}`;
        },
      },
    ),
    defineTool(
      'ide_status',
      'What is open in the IDEs right now: projects, git branch and number of changed files, open files, and run configurations.',
      { ide: IDE_PARAM(ides) },
      [],
      async ({ ide }) => {
        const projects = await openProjects(ide);
        if (projects.length === 0) return NO_PROJECT;
        const reports = await Promise.all(
          projects.map(async (project) => {
            const [git, files, configs] = await Promise.all([
              project.ide.call<{ repositories: GitRepo[] }>('git_status', project.path, { limit: 1 }).catch(() => null),
              project.ide.call<{ openFiles: string[] }>('get_all_open_file_paths', project.path).catch(() => null),
              project.ide
                .call<{ configurations: Array<{ name: string }> }>('get_run_configurations', project.path)
                .catch(() => null),
            ]);
            const repo = git?.repositories[0];
            const changed = repo ? repo.stagedCount + repo.unstagedCount + repo.untrackedCount : 0;
            return [
              `${label(project)}:`,
              repo ? `branch ${repo.currentBranch ?? 'unknown'}, ${repo.isClean ? 'no changes' : `${changed} changed files`};` : 'not a git repository;',
              `open files: ${listFiles(files?.openFiles ?? [])};`,
              `run configurations: ${configs?.configurations.map((c) => c.name).join(', ') || 'none'}.`,
            ].join(' ');
          }),
        );
        return reports.join('\n');
      },
    ),
  ];
}
