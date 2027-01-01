import type { ContentBlock, Message, ToolDefinition } from '../providers/llm/types.ts';
import type { Attachment, PromptFamily, TaskDomain, TaskState } from '../contracts.ts';
import { buildPrompt, estimateTokens, systemMessage, userMessage } from '../providers/index.ts';
import { modePromptContract } from '../interaction/modes.ts';
import { MAX_SKILLS_IN_PROMPT, dedupeSkillsByName, formatSkillOrigin, type SkillInfo, type SkillOrigin } from '../skills/index.ts';
import { walkTreeLines } from '../tools/filesystem/index.ts';
import { readConfinedFile, resolveConfinedPath } from '../path-confinement.ts';
import { promptFamilyFragment } from './prompt-dialects.ts';
import { resolveMentionSection } from './mentions.ts';
import { DEFAULT_REPO_MAP_TOKEN_BUDGET, RepoMapCache, generateRepoMap, planLocalizationSection } from './repo-map.ts';
import { DEFAULT_SCHEMA_MEMORY_TOKEN_BUDGET, memorySectionForWorkspace } from './schema-memory.ts';
import { trimChars } from '../text-safety.ts';
import { INSTRUCTION_HIERARCHY_SECTION, wrapUntrustedToolResult } from './untrusted.ts';
import type { ContextManager, Observation } from './types.ts';
import {
  CLEAR_KEEP_RECENT_TOOL_MESSAGES,
  CLEAR_THRESHOLD,
  CONDENSED_TOOL_OUTPUT,
  clearToolResults,
  estimateMessageTokens,
  type ToolCallInfo,
} from './tool-result-clearing.ts';

export { CONDENSED_TOOL_OUTPUT, estimateMessageTokens };

export type ContextManagerOptions = {
  budget?: number;
  /**
   * Letakkan bagian system prompt yang berubah tiap turn (ikhtisar workspace, rencana) di AKHIR, setelah semua
   * bagian stabil. Tanpa ini awalan identik antar-turn hanya ±10% (cache prefix praktis tak pernah kena). Default
   * false: urutan lama dipertahankan karena memengaruhi perilaku model.
   */
  cacheFriendlyLayout?: boolean;
  /** Product domain of this task. Slide tasks never reach the coding prompt builder (the SlideEngine owns them); kept for callers that tag a run's domain. Absent = coding. */
  domain?: TaskDomain;
  workspaceRoot?: string;
  /** Accepted for back-compat; ignored — vision is assumed for every model. */
  visionEnabled?: boolean;
  maxImageBytes?: number;
  maxImages?: number;
  /** Skills found on disk; advertised so the model can load one via read_skill. */
  skills?: SkillInfo[];
  /**
   * Skills the user explicitly invoked for this task (`/skill <name>`):
   * bodies already rendered (the runtime renders them exactly like a
   * read_skill result) and force-loaded into the prompt, marked as
   * user-invoked. Absent/empty → no section, prompt unchanged.
   */
  invokedSkills?: Array<{ name: string; origin: SkillOrigin; text: string }>;
  /** Project rules text loaded from the workspace (see agent/rules.ts); shown verbatim to the model. */
  rules?: string;
  /** Files the rules text came from, for display in the prompt header. */
  rulesFiles?: string[];
  /** Standing instructions from a file-defined subagent (.daedalus/agents/<name>.md); appended for this run only. */
  agentInstructions?: string;
  /** Name of the subagent running this task, for the prompt header. */
  agentName?: string;
  /**
   * Prompt dialect family (tailor suite). Only non-`generic` families add a
   * framing fragment; generic/unset leaves the prompt byte-identical.
   */
  promptFamily?: PromptFamily;
  /** Workspace-relative paths the user pinned (tailor suite); shown in the workspace overview section. */
  pins?: string[];
  /**
   * Scaffold playbook for this task (agent/scaffold.ts), rendered by the
   * runtime only when the goal asks to create a new framework project.
   * Absent → no section, prompt unchanged.
   */
  scaffoldPlaybook?: string;
  /**
   * Tool-result clearing (agent/tool-result-clearing.ts): past
   * `clearThreshold` of the token budget, old large tool results are
   * replaced by compact placeholders BEFORE the compact pass, so the
   * history keeps its structure (and the placeholders say how to get
   * the content back) instead of the oldest units being dropped whole.
   * Recent results, errors, and ask_user answers are never cleared.
   * Default on; DAEDALUS_CONDENSE=off disables it via the runtime.
   */
  clearToolResults?: boolean;
  /** Fraction of the budget that triggers clearing. Default 0.7. */
  clearThreshold?: number;
  /** Most recent tool results always kept verbatim. Default 6. */
  keepRecentToolMessages?: number;
  /**
   * Repo map + Plan localization (agent/repo-map.ts, Fase 2.4): in Plan
   * mode the prompt carries a deterministic symbol/import map section
   * with candidate files/symbols for the goal, so plan steps cite exact
   * paths. Default on; DAEDALUS_REPO_MAP=off disables via the runtime.
   * Other modes are untouched (prompt byte-identical).
   */
  repoMap?: boolean;
  /** Approximate token budget for the repo-map section. Default 1200. */
  repoMapTokenBudget?: number;
  /**
   * Schema memory (agent/schema-memory.ts, Fase 2.5): BM25-relevant
   * long-term memories injected under a token budget, provenance shown.
   * Default OFF at this layer (direct constructions keep byte-identical
   * prompts); the runtime passes settings.context.schemaMemory (on
   * unless DAEDALUS_SCHEMA_MEMORY=off). No store/memory files in the
   * workspace → no section and nothing is created on disk.
   */
  schemaMemory?: boolean;
  /** Approximate token budget for the memory section. Default 800. */
  schemaMemoryTokenBudget?: number;
};

/**
 * Skill-index clamps (request-size discipline): one long description must
 * not flood every fresh prompt, and the whole index stays under a total
 * character budget. Skills past the character budget are still listed by
 * NAME (origin kept) so the model can load them via read_skill; skills
 * past the count cap keep the existing "+N more" honesty line.
 */
export const MAX_SKILL_DESCRIPTION_CHARS = 160;
export const MAX_SKILL_INDEX_CHARS = 6_000;

const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_IMAGES = 4;
/** Pins shown in the prompt: count, per-file excerpt, and total budget caps. */
export const MAX_PINNED_FILES_IN_PROMPT = 10;
export const MAX_PINNED_LINES_PER_FILE = 6;
export const MAX_PINNED_TOTAL_CHARS = 2_400;

/** Slide task parameters chosen in the Slide composer (generation flow, target count, content language, pre-picked template). Consumed by the SlideEngine (slides/engine.ts); the coding prompt builder never renders them. */
/** Dokumen composer parameters (only meaningful with domain 'dokumen'): sub-mode Ekstrak|Susun, sources to ingest, DOCX to re-layout. */
export type DokumenTaskParams = {
  subMode: 'ekstrak' | 'susun';
  /** Workspace-relative (or absolute) source files to ingest for this run. */
  sources?: string[];
  /** DOCX (workspace-relative) to re-layout; the prompt carries the style instruction. */
  docxPath?: string;
};

export type SlideTaskParams = {
  generation?: 'smart' | 'standard';
  slideCount?: number;
  language?: string;
  templateId?: string;
  /** Built-in design template ("Template bawaan") the deck is poured into (layout pools + furniture + typography). */
  designId?: string;
  /** Imported PPT template (Template dari PPT) whose parsed pages the deck is poured into. */
  customTemplateId?: string;
};


const SLIDE_GOAL_NOUN = /\b(slide|slides|pptx|powerpoint|presentasi|presentation|deck)\b/i;
const SLIDE_GOAL_VERB = /\b(buat|buatkan|bikin|membuat|membuatkan|create|make|generate|build|convert|konversi|ubah|jadikan|susun)\b/i;

/**
 * A goal that asks for a presentation to be produced. Arms the slide
 * completion gate even when the model never touched the deck tools —
 * the markdown shortcut (write a .md draft, report "Selesai") otherwise
 * completes a slide task with zero deck evidence. Question-shaped
 * goals are exempt. Shared by the gate (agent loop) and the
 * coding-domain steering contract below.
 */
export function presentationCreationGoal(goal: string): boolean {
  if (goal.trim().endsWith('?')) return false;
  return SLIDE_GOAL_NOUN.test(goal) && SLIDE_GOAL_VERB.test(goal);
}

/**
 * Coding-domain steering for a presentation-creation goal: the deck
 * tools ride along in the default registry, but without this contract a
 * coding agent improvises a markdown draft and loops on it (the laptop
 * incident). The completion gate enforces the same contract from the
 * other side: no successful export_deck, no done.
 */
export const CODING_SLIDE_GOAL_CONTRACT = [
  'Slide goal in the Coding domain: this task asks for a presentation, so it is a deck job, not a document job.',
  'Build it with the built-in deck tools — create_deck, then add_slide once per slide, set_deck_theme for the design direction, validate_deck, then export_deck. They are available in this run alongside the coding tools.',
  'A markdown/text draft, or slides assembled by a script, does not satisfy this goal. The task is complete only after export_deck succeeds and the .pptx exists.',
].join('\n');

const DIRECT_FILE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf', '.zip', '.tar.gz', '.mp3', '.mp4'];
const SAVE_INTENT = /\b(download|save|simpan|unduh|ambil|fetch|copy|put|get)\b/i;

function hasDirectFileUrl(goal: string): boolean {
  for (const rawToken of goal.split(/\s+/)) {
    const token = trimChars(rawToken, ')"\'`([{<', 'start');
    const candidate = trimChars(token, ')"\'`.,;:!?]}>', 'end');
    if (!candidate.toLowerCase().startsWith('http://') && !candidate.toLowerCase().startsWith('https://')) continue;
    try {
      const pathname = new URL(candidate).pathname.toLowerCase();
      if (DIRECT_FILE_EXTENSIONS.some((ext) => pathname.endsWith(ext))) return true;
    } catch {
      // Not a URL token; keep scanning the goal.
    }
  }
  return false;
}

/**
 * The user's prompt pastes a direct file URL and asks for it to be
 * saved/downloaded. Without steering, models detour through
 * search_images/web_search to "find" a source the user already gave —
 * extra model calls and search round-trips on a one-step job (the live
 * cat-image run spent its first call searching with the URL in hand).
 */
export function directUrlSaveGoal(goal: string): boolean {
  return hasDirectFileUrl(goal) && SAVE_INTENT.test(goal);
}

/** Fast-path contract for a pasted direct file URL: fetch first, never search first. */
export const DIRECT_URL_SAVE_CONTRACT = [
  'Direct file URL in the task: the user pasted the source URL themselves.',
  'Call download_file on that URL FIRST, saving it to a sensible workspace path. Do not run search_images or web_search before it, and do not fetch the page around it — search is for finding a source, and here the source is already given.',
  'After the download, continue with whatever else the task asks (wiring the file in, checking it).',
].join('\n');

/**
 * Context Manager: ordered prompt sections (role, task, plan, constraints),
 * token budgeting, and observation truncation (PLAN.md §3.1).
 *
 * Attachments are listed as metadata for every task. Image bytes are added as
 * OpenAI-compatible `image_url` data URLs only when the caller has resolved
 * that the selected provider/model supports vision; otherwise the prompt says
 * explicitly that the image bytes were not sent.
 */
export class DefaultContextManager implements ContextManager {
  readonly #budget: number;
  readonly #workspaceRoot?: string;
  readonly #maxImageBytes: number;
  readonly #maxImages: number;
  readonly #skills: SkillInfo[];
  readonly #invokedSkills: Array<{ name: string; origin: SkillOrigin; text: string }>;
  readonly #rules?: string;
  readonly #rulesFiles: string[];
  readonly #agentInstructions?: string;
  readonly #agentName?: string;
  readonly #promptFamily: PromptFamily;
  readonly #pins: string[];
  readonly #scaffoldPlaybook?: string;
  readonly #cacheFriendlyLayout: boolean;
  readonly #clearToolResults: boolean;
  readonly #clearThreshold: number;
  readonly #keepRecentToolMessages: number;
  readonly #repoMap: boolean;
  readonly #repoMapTokenBudget: number;
  readonly #schemaMemory: boolean;
  readonly #schemaMemoryTokenBudget: number;
  /** Incremental parse cache shared across turns of this manager. */
  readonly #repoMapCache = new RepoMapCache();

  constructor(options: number | ContextManagerOptions = 16_000) {
    const resolved = typeof options === 'number' ? { budget: options } : options;
    this.#cacheFriendlyLayout = typeof options === 'number' ? false : options.cacheFriendlyLayout === true;
    this.#budget = resolved.budget ?? 16_000;
    this.#workspaceRoot = resolved.workspaceRoot;
    // NOTE: resolved.visionEnabled is accepted for back-compat but ignored:
    // vision is assumed for every model (Farid's decision).
    this.#maxImageBytes = resolved.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.#maxImages = resolved.maxImages ?? DEFAULT_MAX_IMAGES;
    // Deduped by name at the door: whatever list a caller hands in, the
    // prompt advertises each skill once (the loader already dedupes, this
    // keeps the guarantee for direct/raw feeds too).
    const listedSkills = dedupeSkillsByName(resolved.skills ?? []);
    this.#skills = listedSkills;
    this.#invokedSkills = resolved.invokedSkills ?? [];
    this.#rules = resolved.rules;
    this.#rulesFiles = resolved.rulesFiles ?? [];
    this.#agentInstructions = resolved.agentInstructions;
    this.#agentName = resolved.agentName;
    this.#promptFamily = resolved.promptFamily ?? 'generic';
    this.#pins = resolved.pins ?? [];
    this.#scaffoldPlaybook = resolved.scaffoldPlaybook;
    this.#clearToolResults = resolved.clearToolResults !== false;
    this.#clearThreshold = resolved.clearThreshold ?? CLEAR_THRESHOLD;
    this.#keepRecentToolMessages = resolved.keepRecentToolMessages ?? CLEAR_KEEP_RECENT_TOOL_MESSAGES;
    this.#repoMap = resolved.repoMap !== false;
    this.#repoMapTokenBudget = resolved.repoMapTokenBudget ?? DEFAULT_REPO_MAP_TOKEN_BUDGET;
    this.#schemaMemory = resolved.schemaMemory === true;
    this.#schemaMemoryTokenBudget = resolved.schemaMemoryTokenBudget ?? DEFAULT_SCHEMA_MEMORY_TOKEN_BUDGET;
  }

  async buildMessages(state: TaskState, observations: Observation[], tools?: ToolDefinition[]): Promise<Message[]> {
    const workspaceOverview = await this.#workspaceOverview(state);
    // @-mentions resolve in the harness (see mentions.ts), never by the
    // model: no mentions in the goal → no section, prompt byte-identical.
    const mentionSection = await resolveMentionSection(this.#workspaceRoot ?? state.repo_path, state.goal);
    // Repo map + localization: Plan mode only. The map is generated
    // deterministically from the workspace (incrementally cached across
    // turns) and ranked against the goal, so the plan can cite exact
    // files/symbols instead of vague areas. Fail-silent: an unreadable
    // workspace simply omits the section, exactly like the overview.
    let repoMapSection: string | undefined;
    if (this.#repoMap && (state.mode ?? 'auto') === 'plan') {
      const root = this.#workspaceRoot ?? state.repo_path;
      if (root) {
        try {
          const map = await generateRepoMap(await resolveConfinedPath(root, '.'), { cache: this.#repoMapCache });
          if (map.files.length > 0) {
            repoMapSection = planLocalizationSection(map, state.goal, { tokenBudget: this.#repoMapTokenBudget });
          }
        } catch {
          repoMapSection = undefined;
        }
      }
    }
    // Schema memory: fail-silent like the repo map — a corrupt/locked
    // store omits the section instead of failing the run. Searched
    // fresh each build so remember_memory mid-task is reflected.
    let memorySection: string | undefined;
    if (this.#schemaMemory) {
      const root = this.#workspaceRoot ?? state.repo_path;
      if (root) {
        try {
          memorySection = memorySectionForWorkspace(root, state.goal, { tokenBudget: this.#schemaMemoryTokenBudget });
        } catch {
          memorySection = undefined;
        }
      }
    }
    const template = {
      version: '1.0.0',
      sections: [
        { id: 'role', content: 'You are Daedalus, an autonomous coding agent operating on a local repository.' },
        { id: 'instruction-hierarchy', content: INSTRUCTION_HIERARCHY_SECTION },
        { id: 'task', content: state.goal },
        { id: 'repo', content: `Repository: ${state.repo_path}` },
        ...(workspaceOverview
          ? [{
              id: 'workspace',
              content: workspaceOverview,
            }]
          : []),
        ...(mentionSection
          ? [{
              id: 'mentions',
              content: mentionSection,
            }]
          : []),
        ...(repoMapSection
          ? [{
              id: 'repo-map',
              content: repoMapSection,
            }]
          : []),
        ...(memorySection
          ? [{
              id: 'schema-memory',
              content: memorySection,
            }]
          : []),
        { id: 'plan', content: state.steps.map((s) => `- [${s.status}] ${s.intent}`).join('\n') || '(no plan yet)' },
        { id: 'mode', content: modePromptContract(state.mode ?? 'auto') },
        ...(presentationCreationGoal(state.goal)
          ? [{ id: 'slide-goal', content: CODING_SLIDE_GOAL_CONTRACT }]
          : []),
        ...(directUrlSaveGoal(state.goal)
          ? [{ id: 'direct-url', content: DIRECT_URL_SAVE_CONTRACT }]
          : []),
        { id: 'constraints', content: state.constraints.join('\n') || '(none)' },
        {
          id: 'protocol',
          content: 'Respond with a tool call to act, or reply starting with "done: <summary>" when every plan step is satisfied, "replan: <reason>" to amend the plan, or "stop: <reason>" to abort. Read-only inspection (list/read/search) is evidence only: it finishes an inspection step, never an implementation criterion. Before "done:" on a mutating task, call a mutating tool (write_file, edit_file, create_dir) or run_command and let validation prove it. If a previous model response was invalid prose, answer with a concrete tool call next. Do not repeat list_dir/read on the same path: the workspace overview below (and any listing already returned) is your structure reference — with enough structure, mutate (create_dir, write_file, edit_file) instead of exploring further. Bias to action: deliver the working result, not a plan about it; create the folder/file as soon as you know where it goes, and finish with "done: <what you made and where>".',
        },
        // Prompt dialect (tailor suite): framing conventions per model
        // family. `generic` contributes no section at all, keeping the
        // default prompt byte-identical to the pre-dialect one.
        ...(promptFamilyFragment(this.#promptFamily)
          ? [{ id: 'dialect', content: promptFamilyFragment(this.#promptFamily)! }]
          : []),
        ...(this.#scaffoldPlaybook
          ? [{
              id: 'scaffold playbook',
              content: this.#scaffoldPlaybook,
            }]
          : []),
        ...(this.#skills.length
          ? [{
              id: 'skills',
              content: `Available skills (playbooks stored on disk; call the read_skill tool with the skill name to load its full instructions before following it):\n${this.#skillIndexLines()}${this.#skills.length > MAX_SKILLS_IN_PROMPT ? `\n+${this.#skills.length - MAX_SKILLS_IN_PROMPT} more skills available — use read_skill by name` : ''}`,
            }]
          : []),
        ...(this.#invokedSkills.length
          ? [{
              id: 'invoked-skills',
              content: `Skills the user explicitly invoked for this task — their full instructions follow; apply them to this task:\n\n${this.#invokedSkills.map((skill) => skill.text).join('\n\n')}`,
            }]
          : []),
        ...(this.#rules
          ? [{
              id: 'rules',
              content: `Project rules for this workspace${this.#rulesFiles.length ? ` (loaded from ${this.#rulesFiles.join(', ')})` : ''}. Follow them unless they conflict with the task itself:\n${this.#rules}`,
            }]
          : []),
        ...(this.#agentInstructions
          ? [{
              id: 'subagent',
              content: `You are running as the subagent "${this.#agentName ?? 'unnamed'}" (.daedalus/agents). Follow these standing instructions on top of the task and the project rules:\n${this.#agentInstructions}`,
            }]
          : []),
      ],
    };
    if (this.#cacheFriendlyLayout) {
      // Bagian yang berubah tiap turn (ikhtisar workspace, rencana) dipindah ke akhir: awalan system prompt
      // yang identik antar-turn membesar sehingga prefix cache penyedia benar-benar bisa kena.
      const volatileIds = new Set(['workspace', 'plan', 'repo-map']);
      template.sections = [
        ...template.sections.filter((section) => !volatileIds.has(section.id)),
        ...template.sections.filter((section) => volatileIds.has(section.id)),
      ];
    }
    const messages: Message[] = [systemMessage(buildPrompt(template)), userMessage(state.last_observation ?? state.goal)];
    const attachmentMessage = await this.#attachmentMessage(state);
    if (attachmentMessage) messages.push(attachmentMessage);
    for (const observation of observations) {
      if (observation.kind === 'tool_result') {
        messages.push({ role: 'tool', content: wrapUntrustedToolResult(truncate(observation.result.output, 4_000)), tool_call_id: observation.result.call_id });
      } else if (observation.kind === 'assistant') {
        messages.push(observation.message);
      }
    }
    if (tools?.length) {
      messages.push(userMessage(`Available tools: ${tools.map((t) => t.function.name).join(', ')}`));
    }
    // Tool-result clearing runs BEFORE compact: placeholders are small,
    // so far more history units survive the budget than when compact
    // drops the oldest units whole. The observation ledger supplies
    // what the message list alone cannot say — result status (errors
    // are protected), spill paths, and true output sizes.
    let assembled = messages;
    // Protected from both clearing and compact-drop: error results
    // (recovery context) and ask_user answers (user decisions).
    const toolNameByCall = new Map<string, string>();
    for (const observation of observations) {
      if (observation.kind !== 'assistant') continue;
      for (const call of observation.message.tool_calls ?? []) toolNameByCall.set(call.id, call.function.name);
    }
    const protectedCallIds = new Set<string>();
    for (const observation of observations) {
      if (observation.kind !== 'tool_result') continue;
      const { result } = observation;
      const tool = typeof result.meta?.tool === 'string' ? result.meta.tool : toolNameByCall.get(result.call_id);
      if (result.status !== 'ok' || tool === 'ask_user') protectedCallIds.add(result.call_id);
    }
    if (this.#clearToolResults) {
      const callInfo = new Map<string, ToolCallInfo>();
      for (const observation of observations) {
        if (observation.kind !== 'tool_result') continue;
        const { result } = observation;
        const spillPath = typeof result.meta?.spill_path === 'string'
          ? result.meta.spill_path
          : typeof result.meta?.output_compression_spill_path === 'string'
            ? result.meta.output_compression_spill_path
            : undefined;
        const originalChars = typeof result.meta?.output_original_chars === 'number'
          ? Math.max(result.meta.output_original_chars, result.output.length)
          : result.output.length;
        callInfo.set(result.call_id, {
          ...(typeof result.meta?.tool === 'string' ? { tool: result.meta.tool } : {}),
          status: result.status,
          ...(spillPath ? { spillPath } : {}),
          originalChars,
        });
      }
      assembled = clearToolResults(messages, {
        limitTokens: this.#budget,
        threshold: this.#clearThreshold,
        keepRecentToolMessages: this.#keepRecentToolMessages,
        callInfo,
        protectedCallIds,
      }).messages;
    }
    return this.compact(assembled, this.#budget, { protectedCallIds });
  }

  /**
   * The skill index body: at most MAX_SKILLS_IN_PROMPT entries, each
   * description hard-clamped, with a TOTAL character budget for the
   * described lines. Entries past the budget keep their name + origin
   * (the model can still read_skill them); the "+N more" line is added
   * by the caller for skills past the count cap.
   */
  #skillIndexLines(): string {
    const lines: string[] = [];
    let used = 0;
    for (const skill of this.#skills.slice(0, MAX_SKILLS_IN_PROMPT)) {
      const description = skill.description.length > MAX_SKILL_DESCRIPTION_CHARS
        ? `${skill.description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1)}…`
        : skill.description;
      const full = `- ${skill.name}: ${description} (${formatSkillOrigin(skill.origin)})`;
      if (used + full.length + 1 <= MAX_SKILL_INDEX_CHARS) {
        lines.push(full);
        used += full.length + 1;
      } else {
        lines.push(`- ${skill.name} (${formatSkillOrigin(skill.origin)})`);
      }
    }
    return lines.join('\n');
  }

  /**
   * Shallow, filtered workspace tree shipped with every prompt, so the model
   * starts with the repository structure instead of spending its first turns
   * re-listing the root (the classic exploration loop). Dependency/state
   * folders are pruned by the shared tree walker; failures are silent (the
   * section is simply omitted).
   */
  async #workspaceOverview(state: TaskState): Promise<string | undefined> {
    const root = this.#workspaceRoot ?? state.repo_path;
    if (!root) return undefined;
    const pinned = await this.#pinnedSection(root);
    try {
      const { lines, total, truncated } = await walkTreeLines(await resolveConfinedPath(root, '.'), { maxDepth: 2, maxEntries: 60 });
      if (lines.length === 0) return pinned;
      const remainder = truncated ? `\n… (${total - lines.length} more entries, truncated)` : '';
      return [
        `Workspace overview (shallow tree of ${root}; node_modules, .git, .daedalus and dist omitted):`,
        ...lines,
        remainder.trim() ? remainder.trim() : undefined,
        'You already have this overview — do not call list_dir on the workspace root again just to see the structure. List one specific subfolder only when you need deeper detail, and never re-list a directory you have already listed.',
        pinned,
      ].filter(Boolean).join('\n');
    } catch {
      return pinned;
    }
  }

  /**
   * User-pinned paths (tailor suite), appended to the workspace overview:
   * the pin list itself plus a short first-lines excerpt per file, so the
   * model starts oriented around what the user marked important. Hard caps
   * (count, per-file lines, total chars) keep pins from flooding the prompt;
   * an over-cap or unreadable pin degrades to its path alone, silently.
   */
  async #pinnedSection(root: string): Promise<string | undefined> {
    if (this.#pins.length === 0) return undefined;
    const shown = this.#pins.slice(0, MAX_PINNED_FILES_IN_PROMPT);
    const lines: string[] = [
      `Pinned by user (treat as important; ${shown.length} of ${this.#pins.length} pin${this.#pins.length === 1 ? '' : 's'} shown):`,
    ];
    let used = 0;
    let capped = false;
    for (const pin of shown) {
      const excerpt = await this.#pinExcerpt(root, pin);
      const entry = excerpt ? `- ${pin}\n${excerpt}` : `- ${pin}`;
      if (used + entry.length > MAX_PINNED_TOTAL_CHARS) {
        lines.push(`- ${pin}`);
        capped = true;
        continue;
      }
      used += entry.length;
      lines.push(entry);
    }
    if (this.#pins.length > shown.length || capped) {
      lines.push(`… (pinned overview truncated at ${MAX_PINNED_TOTAL_CHARS} chars / ${MAX_PINNED_FILES_IN_PROMPT} entries — read_file a pinned path for its full content)`);
    }
    return lines.join('\n');
  }

  async #pinExcerpt(root: string, pin: string): Promise<string | undefined> {
    try {
      const data = (await readConfinedFile(root, pin)).toString('utf8');
      const head = data.split('\n').slice(0, MAX_PINNED_LINES_PER_FILE).join('\n').trim();
      if (!head) return undefined;
      return head.split('\n').map((line) => `  | ${line}`).join('\n');
    } catch {
      // Directories and unreadable pins still appear as paths.
      return undefined;
    }
  }

  async #attachmentMessage(state: TaskState): Promise<Message | undefined> {
    const attachments = state.attachments ?? [];
    if (attachments.length === 0) return undefined;

    const blocks: ContentBlock[] = [];
    const lines = ['Attached files for this task:'];
    let imagesIncluded = 0;

    for (const attachment of attachments) {
      const mime = attachment.mimeType ?? (attachment.kind === 'image' ? 'image/*' : 'application/octet-stream');
      lines.push(`- ${attachment.kind} ${attachment.name} (${attachment.workspacePath}, ${mime}, ${attachment.size} bytes)`);

      if (attachment.kind !== 'image') continue;
      // Vision is assumed for every model (Farid's decision): image bytes are
      // always sent when readable. Whether the model can actually see them is
      // the model's business; a provider that rejects image_url blocks fails
      // loudly instead of the bytes being silently withheld here.
      if (imagesIncluded >= this.#maxImages) {
        lines.push(`  Image bytes were not sent because the per-request image limit (${this.#maxImages}) was reached.`);
        continue;
      }
      const imageBlock = await this.#imageBlock(state, attachment);
      if (!imageBlock) {
        lines.push('  Image bytes were not sent because the file could not be read inside the workspace or exceeds the image size limit.');
        continue;
      }
      blocks.push(imageBlock);
      imagesIncluded++;
    }

    return {
      role: 'user',
      content: [{ type: 'text', text: lines.join('\n') }, ...blocks],
    };
  }

  async #imageBlock(state: TaskState, attachment: Attachment): Promise<ContentBlock | undefined> {
    const root = this.#workspaceRoot ?? state.repo_path;
    const candidate = attachment.path ?? attachment.workspacePath;
    try {
      const data = await readConfinedFile(root, candidate);
      if (data.length === 0 || data.length > this.#maxImageBytes) return undefined;
      const mime = attachment.mimeType?.startsWith('image/') ? attachment.mimeType : mimeFromName(attachment.name);
      if (!mime) return undefined;
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}` } };
    } catch {
      return undefined;
    }
  }

  async compact(
    messages: Message[],
    budget: number,
    options?: { protectedCallIds?: ReadonlySet<string> },
  ): Promise<Message[]> {
    const system = messages[0];
    // BUG-6 fix: always preserve the goal message (messages[1], the user
    // message with the task goal) — otherwise the model loses the goal
    // while the loop still references it.
    const goal = messages[1];
    const rest = messages.slice(2);
    const head: Message[] = [];
    if (system) head.push(system);
    if (goal) head.push(goal);

    // Pemangkasan harus ATOMIK per giliran tool: assistant(tool_calls) + semua hasil tool-nya satu unit.
    // Versi lama memilih pesan satu per satu dan `continue` pada yang tak muat sambil tetap mengambil pesan
    // lama yang lebih kecil — hasilnya tool_call yatim (assistant ikut, hasil dibuang) atau hasil tool yatim.
    // Provider menolak percakapan seperti itu (400) pada SETIAP turn berikutnya, dan task mati `max_errors`.
    const units: Message[][] = [];
    for (let i = 0; i < rest.length;) {
      const message = rest[i]!;
      if (message.role === 'assistant' && message.tool_calls?.length) {
        const ids = new Set(message.tool_calls.map((call) => call.id));
        const unit: Message[] = [message];
        const answered = new Set<string>();
        let j = i + 1;
        while (j < rest.length && rest[j]!.role === 'tool') {
          const result = rest[j]!;
          if (result.tool_call_id && ids.has(result.tool_call_id)) {
            unit.push(result);
            answered.add(result.tool_call_id);
          }
          j++;
        }
        // Pemanggilan tanpa hasil tercatat (mis. task dihentikan di tengah rombongan call) diberi hasil sintetis
        // supaya percakapan tetap valid.
        for (const call of message.tool_calls) {
          if (!answered.has(call.id)) {
            unit.push({ role: 'tool', tool_call_id: call.id, content: '(result unavailable: the call did not finish or its result was not recorded)' });
          }
        }
        units.push(unit);
        i = j;
        continue;
      }
      if (message.role === 'tool') { i++; continue; } // hasil tool tanpa pemanggil: provider akan menolaknya
      units.push([message]);
      i++;
    }

    // Giliran tool TERBARU wajib ikut: tanpa itu model tidak melihat hasil panggilan yang baru ia buat.
    let anchor = -1;
    for (let i = units.length - 1; i >= 0; i--) {
      if (units[i]![0]!.role === 'assistant' && units[i]![0]!.tool_calls?.length) { anchor = i; break; }
    }
    // Unit terproteksi (hasil error / jawaban ask_user, Fase 2.3): clearing
    // tidak pernah menyentuhnya, dan compact pun tidak boleh membuangnya
    // utuh hanya karena ia yang tertua — unit seperti itu diselamatkan
    // (dipotong head+tail bila sisa anggaran sempit), sementara unit
    // normal tetap sufiks berkesinambungan seperti sebelumnya.
    const protectedIds = options?.protectedCallIds;
    const isProtectedUnit = (unit: Message[]): boolean => protectedIds !== undefined
      && unit.some((m) => m.role === 'tool' && m.tool_call_id !== undefined && protectedIds.has(m.tool_call_id));
    let used = this.estimate(head);
    const kept: Message[][] = [];
    const keptProtected = new Set<Message[]>();
    let omittedMessages = 0;
    let suffixBroken = false;
    for (let i = units.length - 1; i >= 0; i--) {
      let unit = units[i]!;
      const cost = this.estimate(unit);
      const fits = used + cost <= budget;
      if (fits && !suffixBroken) {
        // ikut apa adanya
      } else if (i === anchor) {
        if (!fits) unit = this.#truncateUnit(unit, Math.max(budget - used, 1_500));
      } else if (isProtectedUnit(unit)) {
        if (!fits) {
          const remaining = budget - used;
          if (remaining < 800) { omittedMessages += unit.length; continue; }
          unit = this.#truncateUnit(unit, remaining);
        }
        keptProtected.add(unit);
      } else {
        suffixBroken = true; // sufiks yang berkesinambungan untuk unit normal
        omittedMessages += unit.length;
        continue;
      }
      used += this.estimate(unit);
      kept.unshift(unit);
    }
    // Beri tahu model bahwa riwayat dipangkas (kalau tidak, ia mengira sedang melihat seluruh riwayat).
    let marker: Message | undefined;
    if (omittedMessages > 0) {
      marker = userMessage(`[context trimmed: ${omittedMessages} earlier message(s) were omitted to fit the context window. The task goal and plan above still apply; re-read files with read_file if you need their earlier contents.]`);
      while (kept.length > 1 && used + this.estimate([marker]) > budget) {
        const index = kept.findIndex((unit, idx) => idx !== kept.length - 1
          && !(anchor >= 0 && unit === units[anchor])
          && !keptProtected.has(unit));
        if (index < 0) break;
        used -= this.estimate(kept[index]!);
        kept.splice(index, 1);
      }
    }
    return [...head, ...(marker ? [marker] : []), ...kept.flat()];
  }

  /** Potong isi hasil tool dalam satu unit agar muat di sisa anggaran; struktur pasangan tetap utuh. */
  #truncateUnit(unit: Message[], tokenBudget: number): Message[] {
    const toolCount = unit.filter((m) => m.role === 'tool').length || 1;
    const perToolChars = Math.max(1_000, Math.floor(((tokenBudget * 4) - 800) / toolCount));
    return unit.map((m) => {
      if (m.role !== 'tool' || typeof m.content !== 'string' || m.content.length <= perToolChars) return m;
      const head = Math.floor(perToolChars * 0.6);
      const tail = perToolChars - head;
      return { ...m, content: `${m.content.slice(0, head)}\n…[dipotong agar muat di jendela konteks]…\n${m.content.slice(-tail)}` };
    });
  }


  estimate(messages: Message[]): number {
    let total = 0;
    for (const message of messages) {
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
      total += estimateTokens(text);
      if (message.tool_calls?.length) total += estimateTokens(JSON.stringify(message.tool_calls));
    }
    return total;
  }
}

function mimeFromName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return undefined;
}

/** Truncate large observations with explicit metadata (ACI principle, PLAN.md §2.4). */
export function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const kept = text.slice(0, limit);
  return `${kept}\n…[truncated ${text.length - limit} chars of ${text.length}]`;
}

export const CONDENSE_THRESHOLD = CLEAR_THRESHOLD;
export const CONDENSE_KEEP_RECENT_TOOL_MESSAGES = CLEAR_KEEP_RECENT_TOOL_MESSAGES;

/**
 * Context condensing, now tool-result clearing (agent/tool-result-
 * clearing.ts): when the outgoing list exceeds `threshold` of the
 * context limit, old large tool results are replaced by placeholders
 * naming the tool, its arguments, the removed size, and how to get the
 * content back — stopping as soon as the estimate fits again. Recent
 * results, ask_user answers, and (when the caller supplies status via
 * `callInfo`) errors are never cleared. Kept under the historical name
 * for existing callers; the loop applies it as a second valve over
 * whatever a context manager built.
 */
export function condenseToolOutputs(
  messages: Message[],
  options: {
    limitTokens: number;
    threshold?: number;
    keepRecentToolMessages?: number;
    protectedCallIds?: ReadonlySet<string>;
    callInfo?: ReadonlyMap<string, ToolCallInfo>;
  },
): Message[] {
  return clearToolResults(messages, options).messages;
}

/** Context-meter snapshot attached to MODEL_REQUEST_* event payloads. */
export function contextMeter(messages: Message[], limitTokens: number): { context_estimate_tokens: number; context_limit_tokens: number; context_percent: number } {
  const estimate = estimateMessageTokens(messages);
  const limit = Number.isFinite(limitTokens) && limitTokens > 0 ? limitTokens : 128_000;
  return {
    context_estimate_tokens: estimate,
    context_limit_tokens: limit,
    context_percent: Math.min(100, Math.round((estimate / limit) * 1000) / 10),
  };
}
