import OpenAI from 'openai';
import { getYnabClient, cachedFetch } from './ynab.js';
import { toUSDDisplay, daysAgoInTz, normalizeCategoryName, findCategoryByName, findWeeklyCategory } from './utils.js';
import {
  applyConfigUpdate,
  addThreshold,
  removeThreshold,
  listThresholds,
  type ConfigUpdate,
  type Threshold,
  type UserConfig,
} from './config.js';
import { refreshUserSchedule } from './scheduler.js';

export type ChatMessage = { role: 'user' | 'assistant'; content: string };
export type LlmApiMode = 'responses' | 'chat';
export type LlmReasoningEffort = Exclude<OpenAI.ReasoningEffort, null>;

export interface LlmConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  apiMode: LlmApiMode;
  reasoningEffort?: LlmReasoningEffort;
  timeoutMs: number;
}

const DEFAULT_API_MODE: LlmApiMode = 'responses';
const DEFAULT_LLM_TIMEOUT_MS = 25_000;
// Gives reasoning models headroom for internal thinking without tripping output
// caps; the system prompt and MAX_TELEGRAM_LENGTH still bound visible replies.
const MAX_OUTPUT_TOKENS = 1500;
const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

// Parses and validates LLM_* env vars explicitly (no silent fallbacks to a
// hardcoded provider or model).
export function resolveLlmConfig(): { config: LlmConfig } | { errors: string[] } {
  const errors: string[] = [];

  const apiKey = process.env.LLM_API_KEY?.trim() ?? '';
  if (!apiKey) errors.push('LLM_API_KEY is not set');

  const baseURL = process.env.LLM_BASE_URL?.trim() ?? '';
  if (!baseURL) {
    errors.push('LLM_BASE_URL is not set (e.g. https://api.x.ai/v1)');
  } else {
    try {
      const parsed = new URL(baseURL);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push(`LLM_BASE_URL must use http or https (got "${baseURL}")`);
      }
    } catch {
      errors.push(`LLM_BASE_URL is not a valid URL (got "${baseURL}")`);
    }
  }

  const model = process.env.LLM_MODEL?.trim() ?? '';
  if (!model) errors.push('LLM_MODEL is not set (e.g. grok-4.20-non-reasoning)');

  const rawMode = process.env.LLM_API_MODE?.trim().toLowerCase();
  let apiMode: LlmApiMode = DEFAULT_API_MODE;
  if (rawMode) {
    if (rawMode === 'responses' || rawMode === 'chat') {
      apiMode = rawMode;
    } else {
      errors.push(`LLM_API_MODE must be "responses" or "chat" (got "${process.env.LLM_API_MODE}")`);
    }
  }

  const rawEffort = process.env.LLM_REASONING_EFFORT?.trim().toLowerCase();
  let reasoningEffort: LlmReasoningEffort | undefined;
  if (rawEffort) {
    if (VALID_REASONING_EFFORTS.has(rawEffort)) {
      reasoningEffort = rawEffort as LlmReasoningEffort;
    } else {
      errors.push(
        `LLM_REASONING_EFFORT must be one of ${[...VALID_REASONING_EFFORTS].join(', ')} (got "${process.env.LLM_REASONING_EFFORT}")`
      );
    }
  }

  const rawTimeout = process.env.LLM_TIMEOUT_MS?.trim();
  let timeoutMs = DEFAULT_LLM_TIMEOUT_MS;
  if (rawTimeout) {
    const parsed = Number(rawTimeout);
    if (Number.isInteger(parsed) && parsed >= 1000) {
      timeoutMs = parsed;
    } else {
      errors.push(`LLM_TIMEOUT_MS must be an integer >= 1000 (got "${process.env.LLM_TIMEOUT_MS}")`);
    }
  }

  if (errors.length > 0) return { errors };
  return { config: { apiKey, baseURL, model, apiMode, reasoningEffort, timeoutMs } };
}

export function getLlmTimeoutMs(): number {
  const resolved = resolveLlmConfig();
  return 'config' in resolved ? resolved.config.timeoutMs : DEFAULT_LLM_TIMEOUT_MS;
}

// Lazily instantiated and reused across inbound Telegram messages.
let cachedClient: { key: string; client: OpenAI } | null = null;

function getLlmClient(config: LlmConfig): OpenAI {
  const key = `${config.apiKey}\0${config.baseURL}\0${config.timeoutMs}`;
  if (!cachedClient || cachedClient.key !== key) {
    cachedClient = {
      key,
      client: new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        timeout: config.timeoutMs,
        maxRetries: 1,
      }),
    };
  }
  return cachedClient.client;
}

interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

// Tools that let a user edit their own weekly digest settings and balance alerts
// by chatting with the bot. Neither carries a "user" parameter — the executor
// binds both to the authenticated caller, so a user can only change their own.
const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'ynab_update_config',
    description:
      "Update the user's own weekly budget digest settings. Use when they ask to change which " +
      'categories appear in their digest, when it is sent, its timezone, or how amounts are shown. ' +
      'categories is a FULL replacement list — to add or remove one, send the complete new list ' +
      "(the user's current categories are in the system prompt). Only include fields being changed.",
    parameters: {
      type: 'object',
      properties: {
        categories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Full replacement list of YNAB category names to show in the digest',
        },
        schedule: {
          type: 'string',
          description: 'Cron expression for when the digest sends, e.g. "0 9 * * 5" = Friday 9am',
        },
        timezone: {
          type: 'string',
          description: 'IANA timezone name, e.g. "America/Chicago"',
        },
        format_field: {
          type: 'string',
          enum: ['balance', 'budgeted', 'activity'],
          description: 'Which amount to show per category: balance (remaining), budgeted, or activity (spent)',
        },
        show_goal_progress: {
          type: 'boolean',
          description: 'Whether to append goal funding percentage for categories that have a goal',
        },
        header_note: {
          type: 'string',
          description: 'Custom note prepended to the digest, or empty string to remove it',
        },
      },
    },
  },
  {
    name: 'ynab_manage_alerts',
    description:
      "Manage the user's proactive balance alerts. Use 'add' when they want to be notified " +
      'when a category crosses an amount (e.g. "tell me when Coffee Shops gets to $15 or below" → ' +
      "add Coffee Shops at 15 at_or_below). Use 'remove' to stop an alert, and 'list' to show " +
      "current alerts. The user's current alerts are in the system prompt.",
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'remove', 'list'],
          description: 'What to do: add or replace an alert, remove one, or list all alerts',
        },
        category: {
          type: 'string',
          description: 'YNAB category name the alert is for (required for add and remove)',
        },
        amount: {
          type: 'number',
          description: 'Dollar threshold to alert on, e.g. 15 (required for add)',
        },
        direction: {
          type: 'string',
          enum: ['at_or_below', 'at_or_above'],
          description: 'Notify when the remaining balance is at_or_below (default) or at_or_above the amount',
        },
      },
      required: ['action'],
    },
  },
];

// strict: false because both tools have optional parameters (OpenAI/xAI strict
// mode requires every property to be listed in `required`).
const RESPONSES_TOOLS: OpenAI.Responses.FunctionTool[] = TOOL_SPECS.map((t) => ({
  type: 'function',
  name: t.name,
  description: t.description,
  parameters: t.parameters,
  strict: false,
}));

const CHAT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = TOOL_SPECS.map((t) => ({
  type: 'function',
  function: {
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  },
}));

interface AlertToolInput {
  action?: 'add' | 'remove' | 'list';
  category?: string;
  amount?: number;
  direction?: Threshold['direction'];
}

function formatThreshold(t: Threshold): string {
  const verb = t.direction === 'at_or_above' ? '≥' : '≤';
  return `${t.category} ${verb} $${t.amount.toFixed(2)}`;
}

// Resolves a user-supplied category name against the live YNAB categories. On a hit
// returns the canonical category (so we store the real name, e.g. "☕️ Coffee Shops",
// which the cron alert engine then matches exactly). On a miss returns a few close
// suggestions so the caller can tell the user instead of saving an alert that would
// never fire because the category name was mistyped.
async function resolveCategory(
  name: string
): Promise<{ category: { name: string } } | { suggestions: string[] }> {
  const api = getYnabClient();
  const budgetId = process.env.YNAB_BUDGET_ID ?? 'last-used';
  const response = await cachedFetch(
    `categories:${budgetId}`,
    () => api.categories.getCategories(budgetId)
  );
  const allCategories = response.data.category_groups.flatMap((g) => g.categories);

  const match = findCategoryByName(allCategories, name);
  if (match) return { category: match };
  // A base name for weekly splits ("Eating Out" → "Eating Out 1st–7th", …) is kept
  // as typed; the alert engine resolves it to the current week on each run.
  if (findWeeklyCategory(allCategories, name)) return { category: { name } };

  // No match — offer up to 5 visible categories that share a word with the query.
  const words = normalizeCategoryName(name).split(' ').filter(Boolean);
  const suggestions = allCategories
    .filter((c) => !c.deleted && !c.hidden)
    .map((c) => ({ name: c.name, overlap: words.filter((w) => normalizeCategoryName(c.name).includes(w)).length }))
    .filter((c) => c.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, 5)
    .map((c) => c.name);
  return { suggestions };
}

// Executes the alerts tool for a fixed user. Returns a short result string fed
// back to the model. No cron refresh needed — the alert job reloads config each run.
async function runAlertTool(userName: string, input: unknown): Promise<string> {
  const { action, category, amount, direction } = (input ?? {}) as AlertToolInput;

  if (action === 'list') {
    const alerts = listThresholds(userName);
    if (alerts.length === 0) return 'No alerts are set.';
    return `Current alerts: ${alerts.map(formatThreshold).join('; ')}.`;
  }

  if (action === 'add') {
    if (!category) return 'A category is required to add an alert.';
    if (amount === undefined || !Number.isFinite(amount)) return 'A dollar amount is required to add an alert.';

    // Verify the category exists in YNAB before saving, so a mistyped name surfaces
    // immediately rather than as a silently-missing notification later.
    let resolved: { category: { name: string } } | { suggestions: string[] };
    try {
      resolved = await resolveCategory(category);
    } catch {
      return `I couldn't reach YNAB to verify "${category}" just now, so I did not set the alert. Please try again in a moment.`;
    }
    if ('suggestions' in resolved) {
      const hint = resolved.suggestions.length > 0 ? ` Did you mean: ${resolved.suggestions.join(', ')}?` : '';
      return `I couldn't find a YNAB category named "${category}", so I did NOT set an alert.${hint}`;
    }

    // Store the canonical YNAB name so the cron engine matches it exactly.
    const result = await addThreshold(userName, { category: resolved.category.name, amount, direction });
    return 'error' in result ? result.error : `Set alert — ${result.change}.`;
  }

  if (action === 'remove') {
    if (!category) return 'A category is required to remove an alert.';
    const result = await removeThreshold(userName, category);
    return 'error' in result ? result.error : `${result.change}.`;
  }

  return 'Unknown alert action. Use add, remove, or list.';
}

// Executes the config tool for a fixed user, then refreshes their cron task if the
// schedule changed. Returns a short result string fed back to the model.
async function runConfigTool(userName: string, input: unknown): Promise<string> {
  const update = (input ?? {}) as ConfigUpdate;

  // Verify every digest category exists in YNAB before saving (as the alert tool
  // does), so a typo is caught now instead of surfacing as a warning line in the
  // next digest. All-or-nothing: one bad name saves nothing.
  if (update.categories !== undefined) {
    const canonical: string[] = [];
    const problems: string[] = [];
    for (const name of update.categories) {
      let resolved: Awaited<ReturnType<typeof resolveCategory>>;
      try {
        resolved = await resolveCategory(name);
      } catch {
        return "I couldn't reach YNAB to verify the categories just now, so I did not change the digest. Please try again in a moment.";
      }
      if ('category' in resolved) {
        canonical.push(resolved.category.name);
      } else {
        const hint = resolved.suggestions.length > 0 ? ` (did you mean: ${resolved.suggestions.join(', ')}?)` : '';
        problems.push(`"${name}"${hint}`);
      }
    }
    if (problems.length > 0) {
      return `I couldn't find these YNAB categories, so I did NOT change the digest: ${problems.join('; ')}.`;
    }
    update.categories = canonical;
  }

  const result = await applyConfigUpdate(userName, update);
  if ('error' in result) return result.error;
  if (result.changes.length === 0) return 'No changes were specified.';
  if (update.schedule !== undefined || update.timezone !== undefined) refreshUserSchedule(userName);
  return `Updated ${userName}'s digest — ${result.changes.join('; ')}.`;
}

function describeDigestSettings(user: UserConfig): string {
  const f = user.format;
  const alerts = user.thresholds && user.thresholds.length > 0
    ? user.thresholds.map(formatThreshold).join(', ')
    : '(none)';
  return [
    'YOUR CURRENT DIGEST SETTINGS:',
    `- Categories shown: ${user.categories.join(', ') || '(none)'}`,
    `- Schedule (cron): ${user.schedule}`,
    `- Timezone: ${user.timezone}`,
    `- Amount shown: ${f.field}`,
    `- Goal progress: ${f.showGoalProgress ? 'on' : 'off'}`,
    `- Header note: ${f.headerNote || '(none)'}`,
    `- Balance alerts: ${alerts}`,
  ].join('\n');
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  );
  return Promise.race([promise, timeout]);
}

export async function fetchYnabContext(timezone: string): Promise<string> {
  const api = getYnabClient();
  const budgetId = process.env.YNAB_BUDGET_ID ?? 'last-used';

  const now = new Date();
  const todayLabel = now.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: timezone,
  });
  const monthLabel = now.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: timezone });

  // Anchor the 14-day window to the user's local date so it doesn't drift by a
  // day near midnight (the date labels above are already timezone-aware).
  const sinceDateStr = daysAgoInTz(14, timezone);

  const [catResponse, txResponse] = await Promise.all([
    cachedFetch(`categories:${budgetId}`, () => api.categories.getCategories(budgetId)),
    cachedFetch(
      `transactions:${budgetId}:${sinceDateStr}`,
      () => api.transactions.getTransactions(budgetId, sinceDateStr)
    ),
  ]);

  const categoryLines = catResponse.data.category_groups
    .filter((g) => !g.hidden && g.name !== 'Internal Master Category')
    .flatMap((g) =>
      g.categories
        .filter((c) => !c.hidden && !c.deleted)
        .map((c) => `${c.name}: ${toUSDDisplay(c.balance)} left, ${toUSDDisplay(-c.activity)} spent this month`)
    )
    .join('\n');

  const txLines = txResponse.data.transactions
    .filter((t) => !t.deleted)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 40)
    .map((t) => `${t.date} | ${t.payee_name ?? 'Unknown'} | ${t.category_name ?? 'Uncategorized'} | ${toUSDDisplay(t.amount)}`)
    .join('\n');

  return `Today: ${todayLabel}\nMonth: ${monthLabel}\n\nCATEGORIES (remaining balance and spent so far this calendar month):\n${categoryLines}\n\nRECENT TRANSACTIONS (last 14 days):\n${txLines || 'None'}`;
}

async function executeTool(userName: string, toolName: string, rawArgs: string): Promise<string> {
  let parsed: unknown;
  try {
    parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Invalid JSON arguments for ${toolName}: ${msg}`;
  }

  if (toolName === 'ynab_update_config') return runConfigTool(userName, parsed);
  if (toolName === 'ynab_manage_alerts') return runAlertTool(userName, parsed);
  return `Unknown tool: ${toolName}`;
}

async function askViaResponses(
  client: OpenAI,
  config: LlmConfig,
  userName: string,
  system: string,
  question: string,
  history: ChatMessage[]
): Promise<string> {
  const input: OpenAI.Responses.ResponseInputItem[] = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: question },
  ];

  // Agentic loop: let the model call tools (and see their results) before it
  // produces its final text reply. Bounded so a misbehaving model can't spin.
  for (let turn = 0; turn < 4; turn++) {
    const response = await client.responses.create({
      model: config.model,
      instructions: system,
      input,
      tools: RESPONSES_TOOLS,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      // Keep household budget data out of 30-day provider-side response storage.
      store: false,
      ...(config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}),
    });

    const functionCalls = response.output.filter(
      (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === 'function_call'
    );

    if (functionCalls.length > 0) {
      // Replay reasoning, message, and function_call items unchanged so
      // reasoning models keep their context across tool turns.
      const replayable = response.output.filter(
        (
          item
        ): item is
          | OpenAI.Responses.ResponseReasoningItem
          | OpenAI.Responses.ResponseFunctionToolCall
          | OpenAI.Responses.ResponseOutputMessage =>
          item.type === 'reasoning' || item.type === 'function_call' || item.type === 'message'
      );
      input.push(...replayable);
      for (const call of functionCalls) {
        const output = await executeTool(userName, call.name, call.arguments);
        input.push({
          type: 'function_call_output',
          call_id: call.call_id,
          output,
        });
      }
      continue;
    }

    const text = response.output_text.trim();
    if (!text) {
      console.warn(
        `[Assistant] Empty response from ${config.model} (status=${response.status}, reason=${response.incomplete_details?.reason ?? 'none'})`
      );
      return 'Sorry, I could not generate a response.';
    }
    return text;
  }

  return "Sorry, that took too many steps — try rephrasing what you'd like to change.";
}

async function askViaChatCompletions(
  client: OpenAI,
  config: LlmConfig,
  userName: string,
  system: string,
  question: string,
  history: ChatMessage[]
): Promise<string> {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: system },
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: question },
  ];

  for (let turn = 0; turn < 4; turn++) {
    const response = await client.chat.completions.create({
      model: config.model,
      messages,
      tools: CHAT_TOOLS,
      max_completion_tokens: MAX_OUTPUT_TOKENS,
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
    });

    const choice = response.choices[0];
    const message = choice?.message;
    const toolCalls = message?.tool_calls ?? [];

    if (message && toolCalls.length > 0) {
      messages.push(message);
      for (const toolCall of toolCalls) {
        if (toolCall.type !== 'function') {
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: `Unsupported tool call type: ${toolCall.type}`,
          });
          continue;
        }
        const output = await executeTool(userName, toolCall.function.name, toolCall.function.arguments);
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: output,
        });
      }
      continue;
    }

    const text = (message?.content ?? '').trim();
    if (!text) {
      console.warn(
        `[Assistant] Empty chat completion from ${config.model} (finish_reason=${choice?.finish_reason ?? 'none'})`
      );
      return 'Sorry, I could not generate a response.';
    }
    return text;
  }

  return "Sorry, that took too many steps — try rephrasing what you'd like to change.";
}

export async function askAssistant(
  user: UserConfig,
  ynabContext: string,
  question: string,
  maxLength: number,
  history: ChatMessage[] = []
): Promise<string> {
  const resolved = resolveLlmConfig();
  if ('errors' in resolved) {
    throw new Error(`LLM configuration error: ${resolved.errors.join('; ')}`);
  }
  const { config } = resolved;
  const client = getLlmClient(config);

  const system =
    `You are a personal budget assistant for ${user.name}. ` +
    `Answer questions about their YNAB budget using the data below. ` +
    `Keep every reply under ${maxLength} characters — be direct and specific. ` +
    `Do not mention category IDs or technical terms. ` +
    `Some categories are split by day of month (e.g. "Groceries 1st–7th", "Groceries 8th–15th") — ` +
    `use Today's date to pick the right range when the user asks about "this week" or uses the base name. ` +
    `For how-much-have-we-spent questions, use each category's "spent this month" total, not the transaction list. ` +
    `Format negative dollar amounts as "🔻 ($15.00)" — a red down-triangle followed by the amount in ` +
    `parentheses; format positive amounts plainly as "$15.00". ` +
    `You can also change ${user.name}'s weekly digest settings with the ynab_update_config tool ` +
    `when they ask (e.g. "add Rent to my summary", "send it Fridays at 8am", "show budgeted instead"). ` +
    `Use the ynab_manage_alerts tool to set, remove, or list proactive balance alerts ` +
    `(e.g. "notify me when Coffee Shops gets to $15 or below"). ` +
    `After using either tool, confirm what changed in plain language. ` +
    `If a tool result says it could not find the category or did not set the alert, ` +
    `relay that to the user verbatim — do NOT claim the alert was set, and pass along any suggested category names. ` +
    `If you cannot answer from the data provided, say so briefly. ` +
    `Earlier messages in this conversation are included — use them to resolve follow-ups ` +
    `(e.g. a short answer to a clarifying question you asked).\n\n` +
    `${describeDigestSettings(user)}\n\n${ynabContext}`;

  return config.apiMode === 'chat'
    ? askViaChatCompletions(client, config, user.name, system, question, history)
    : askViaResponses(client, config, user.name, system, question, history);
}
