#!/usr/bin/env node
/**
 * ZCode 时间预算 hook
 *
 * 每轮对话注入时间参数（当前时刻、本轮预算、已用时长），让模型按预算控制思考与行动节奏。
 *
 *   node time-budget.mjs rules    SessionStart：注入节奏规则（pace-rules.md）
 *   node time-budget.mjs prompt   UserPromptSubmit：推断本轮预算，开始计时
 *   node time-budget.mjs tool     PostToolUse：累计工具调用，在关键节点提醒
 *   node time-budget.mjs doctor   手动自检：打印运行时、数据目录、生效配置，并跑一遍自测
 *
 * 任何异常都静默放行（退出码 0、无输出），不会阻塞会话。
 */
import {
  appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------- 可配置项 ----------

/** 默认配置；数据目录下 config.json 的同名字段可以覆盖 */
const DEFAULTS = {
  /** 各档默认预算（分钟）：fast 轻量请求 / normal 常规开发 / deep 重任务 */
  budgetMin: { fast: 2, normal: 8, deep: 40 },
  /** 每轮最多提醒次数（0 表示不提醒），避免长任务被刷屏 */
  maxNotes: 12,
};
/** 状态文件保留时长 */
const STATE_TTL_MS = 24 * 60 * 60 * 1000;

/** 命中后倾向按"轻量请求"处理的措辞 */
const FAST_WORDS = /快速|快点|赶紧|马上|立刻|立即|简单|随手|顺便|顺带|只改|只要|只需|一句话|直接(?:给|说|回|告诉|改)|别想|不用想|不要想|小改|秒回/g;
/** 命中后倾向按"重任务"处理的措辞 */
const DEEP_WORDS = /重构|架构|彻底|深入|仔细|认真|全面|排查|审计|评审|调研|研究|设计|疑难|复杂|完整|详细|穷举|逐行|深度|缜密|严谨/g;
/** 纯提问里常见的疑问词 */
const QUESTION_WORDS = /什么|为什么|为啥|怎么|怎样|如何|哪个|哪些|哪里|哪儿|是否|会不会|有没有|是不是|能不能|可不可以|区别|意思|干嘛|多大|多少|多久|吗|呢|\?|？/;
/** 要求动手做事时常见的动词 */
const ACTION_WORDS = /实现|添加|加上|新增|修改|改成|修复|修一下|改一下|解决|处理|搞定|写|创建|新建|删除|去掉|重构|迁移|替换|补上|接入|支持|优化|调整|封装|抽出|合并|拆分|重写|部署|安装|配置|执行|运行|做成|做个|做一个|帮我做|给我做|开发|生成|构建|制作|打包|转成|搞|弄/;
/** "继续"之类的续接消息：沿用上一轮的预算，重新计时 */
const CONTINUE_RE = /^(?:请|好|嗯|那|ok|okay)?\s*(?:继续|接着|往下|下一步|go\s*on|continue)/i;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const statePath = (dir, sid) => join(dir, `${sid}.json`);
const callsPath = (dir, sid) => join(dir, `${sid}.calls`);
const notesPath = (dir, sid) => join(dir, `${sid}.notes`);
const markPath = (dir, sid, name) => join(dir, `${sid}.${name}`);

// ---------- 每轮开始 ----------

const OPENER = {
  explicit: (b) => `本轮限时 ${fmtBudget(b)}：按这个时长安排节奏，到点交付。`,
  fast: (b) => `本轮预算约 ${fmtBudget(b)}：这是轻量请求，不展开推演，直接给结果。`,
  normal: (b) => `本轮预算约 ${fmtBudget(b)}：思考保持简短，够决定下一步就停；动手一次到位，不反复推敲。`,
  deep: (b) => `本轮预算约 ${fmtBudget(b)}：可以想清楚再动手，但每个结论想一次就定，不反复推翻。`,
};

function onPrompt(input, now, dir, config) {
  mkdirSync(dir, { recursive: true });
  cleanup(dir, now);
  const sid = sessionIdOf(input);
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const prev = readJson(statePath(dir, sid), null);
  const resumable = prev && Number.isFinite(prev.budgetSec);

  let level;
  let budgetSec = parseExplicitBudget(prompt);
  if (budgetSec !== null) {
    level = "explicit";
  } else if (resumable && CONTINUE_RE.test(prompt.trim())) {
    level = prev.level ?? "normal";
    budgetSec = prev.budgetSec;
  } else {
    level = classify(prompt);
    budgetSec = config.budgetMin[level] * 60;
  }

  // 上一轮的计数和标记一并清掉
  for (const name of readdirSync(dir)) {
    if (name.startsWith(`${sid}.`) && name !== `${sid}.json`) unlinkSync(join(dir, name));
  }
  writeFileSync(statePath(dir, sid), JSON.stringify({ start: now, budgetSec, level }));

  return `[时间预算] 现在 ${fmtClock(now)}。${OPENER[level](budgetSec)}`;
}

/**
 * 按消息的措辞和篇幅判断任务量：fast / normal / deep。
 * 判小了会催着提前收尾，所以拿不准时往大了算：常规开发指令往往也只有十几个字，不能按篇幅算轻量。
 */
function classify(text) {
  const t = text.trim();
  const fast = count(FAST_WORDS, t);
  const deep = count(DEEP_WORDS, t);
  if (deep > 0) return deep > fast ? "deep" : "normal";
  if (fast > 0) return t.length > 800 ? "normal" : "fast";
  if (t.length > 3000) return "deep";
  if (QUESTION_WORDS.test(t) && !ACTION_WORDS.test(t)) return "fast";
  return "normal";
}

const CN_NUM = { 半: 0.5, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5 };
const UNIT_SEC = {
  毫秒: 0.001, 秒钟: 1, 秒: 1, 分钟: 60, 分: 60, 个小时: 3600, 小时: 3600, 钟头: 3600,
  hr: 3600, h: 3600, min: 60, m: 60, s: 1,
};
const EXPLICIT_RE = /(?:限时|预算|给你|最多|不超过|控制在)\s*(\d+(?:\.\d+)?|半|一|两|二|三|四|五)\s*(毫秒|秒钟|秒|分钟|分|个小时|小时|钟头|hr|h|min|m|s)(?![a-z])/i;

/** 找出消息里显式给出的时长（"限时 5 分钟""给你半小时""最多 2h"），没有则返回 null */
function parseExplicitBudget(text) {
  const m = EXPLICIT_RE.exec(text);
  if (!m) return null;
  const sec = (CN_NUM[m[1]] ?? Number(m[1])) * UNIT_SEC[m[2].toLowerCase()];
  return Number.isFinite(sec) && sec > 0 ? Math.min(8 * 3600, Math.max(30, sec)) : null;
}

// ---------- 每次工具调用之后 ----------

function onTool(input, now, dir, config) {
  const sid = sessionIdOf(input);
  const state = readJson(statePath(dir, sid), null);
  if (!state || !Number.isFinite(state.start) || !Number.isFinite(state.budgetSec) || state.budgetSec <= 0) return null;

  appendFileSync(callsPath(dir, sid), `${now}\n`);
  if (countLines(notesPath(dir, sid)) >= config.maxNotes) return null;

  const calls = countLines(callsPath(dir, sid));
  const elapsed = Math.max(0, now - state.start) / 1000;
  const mark = nextMark(dir, sid, state.budgetSec, elapsed / state.budgetSec, calls);
  if (!mark) return null;

  appendFileSync(notesPath(dir, sid), `${mark.key}\n`);
  return noteFor(mark, state.budgetSec, elapsed, calls);
}

/** 返回本次应当提醒的节点（已提醒过的跳过），没有则返回 null */
function nextMark(dir, sid, budgetSec, ratio, calls) {
  if (ratio >= 0.5) {
    const key = ratio < 1 ? "0.5" : ratio < 1.5 ? "1" : ratio < 2 ? "1.5" : String(Math.floor(ratio));
    if (claim(markPath(dir, sid, `r${key}`))) return { kind: "ratio", key };
  }
  // 取已越过的最大调用次数节点，并发调用时不会因为跳号而漏掉
  const hit = callMarks(budgetSec).filter((m) => calls >= m).pop();
  if (hit !== undefined && claim(markPath(dir, sid, `c${hit}`))) return { kind: "calls", key: String(hit) };
  return null;
}

/** 工具调用次数的提醒节点：预算越长，节点越稀疏 */
function callMarks(budgetSec) {
  const base = Math.min(60, Math.max(8, Math.round((budgetSec / 60) * 2.5)));
  return [1, 2, 4, 8, 16].map((k) => base * k);
}

function noteFor({ kind, key }, budgetSec, elapsed, calls) {
  const used = `已用 ${fmtElapsed(elapsed)} / 预算 ${fmtBudget(budgetSec)}`;
  if (kind === "calls") {
    return `[时间预算] ${used}，工具调用已达 ${calls} 次。合并可并行的操作，让每次调用都直接推进交付。`;
  }
  if (key === "0.5") return `[时间预算] ${used}（过半），工具调用 ${calls} 次。停止扩展调查，集中完成核心部分。`;
  if (key === "1") return `[时间预算] ${used}（到点），工具调用 ${calls} 次。只做交付必需的步骤。`;
  if (key === "1.5") return `[时间预算] ${used}（超出 50%），工具调用 ${calls} 次。收尾：交付已有结果，未完成的如实列出。`;
  return `[时间预算] ${used}（超出 ${Math.round((Number(key) - 1) * 100)}%），工具调用 ${calls} 次。立即结束并汇报。`;
}

// ---------- 会话开始：注入节奏规则 ----------

/** 读取 pace-rules.md，并把 {{fast}} {{normal}} {{deep}} 换成生效的预算 */
function readRules(config) {
  const minutes = (level) => fmtBudget(config.budgetMin[level] * 60);
  return readFileSync(join(SCRIPT_DIR, "pace-rules.md"), "utf8")
    .trim()
    .replace(/\{\{(fast|normal|deep)\}\}/g, (_, level) => minutes(level));
}

// ---------- 手动自检 ----------

function doctor() {
  const dir = resolveDataDir();
  const lines = [
    `运行时：${process.execPath}${process.env.ELECTRON_RUN_AS_NODE ? "（ZCode 自带运行时）" : ""}`,
    `Node 版本：${process.version}`,
    `插件目录：${SCRIPT_DIR}`,
    `数据目录：${dir}`,
  ];
  try {
    mkdirSync(dir, { recursive: true });
    lines.push(`数据目录可写：${isWritable(dir) ? "是" : "否"}`);
    lines.push(`生效配置：${JSON.stringify(loadConfig(dir))}`);
    lines.push(`节奏规则文件：${existsSync(join(SCRIPT_DIR, "pace-rules.md")) ? "存在" : "缺失"}`);
    lines.push(`自检：${selfTest() ? "通过" : "失败"}`);
  } catch (error) {
    lines.push(`自检：失败（${error instanceof Error ? error.message : String(error)}）`);
  }
  return lines.join("\n");
}

/** 在临时目录里走一遍“开始一轮 + 20 次工具调用”，应当恰好提醒一次 */
function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "time-budget-selftest-"));
  try {
    const now = Date.now();
    if (!onPrompt({ session_id: "selftest", prompt: "帮我把登录接口加上 token 刷新" }, now, dir, DEFAULTS)) return false;
    let notes = 0;
    for (let i = 0; i < 20; i++) {
      if (onTool({ session_id: "selftest" }, now, dir, DEFAULTS)) notes++;
    }
    return notes === 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isWritable(dir) {
  const probe = join(dir, ".write-probe");
  try {
    writeFileSync(probe, "");
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

// ---------- 配置 ----------

/**
 * 数据目录，状态文件和 config.json 都放这里：
 * TIME_BUDGET_STATE_DIR（测试或手工指定）> 插件数据目录 > 脚本旁的 state/
 */
function resolveDataDir() {
  if (process.env.TIME_BUDGET_STATE_DIR) return process.env.TIME_BUDGET_STATE_DIR;
  const pluginData = process.env.ZCODE_PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA;
  return pluginData ? join(pluginData, "time-budget") : join(SCRIPT_DIR, "state");
}

/** 读取 config.json 并与默认配置合并；缺失或非法的值一律用默认值 */
function loadConfig(dir) {
  const file = readJson(join(dir, "config.json"), null);
  const budgetMin = { ...DEFAULTS.budgetMin };
  if (file?.budgetMin && typeof file.budgetMin === "object") {
    for (const level of Object.keys(budgetMin)) {
      if (isPositive(file.budgetMin[level])) budgetMin[level] = file.budgetMin[level];
    }
  }
  const maxNotes = Number.isFinite(file?.maxNotes) && file.maxNotes >= 0 ? Math.floor(file.maxNotes) : DEFAULTS.maxNotes;
  return { budgetMin, maxNotes };
}

// ---------- 工具函数 ----------

function sessionIdOf(input) {
  const raw = input.session_id ?? input.sessionId ?? process.env.ZCODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? "default";
  return String(raw).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
}

function readInput() {
  if (process.stdin.isTTY) return {};
  return JSON.parse(readFileSync(0, "utf8") || "{}");
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** 数日志行数；文件不存在时为 0 */
function countLines(path) {
  try {
    return readFileSync(path, "utf8").split("\n").length - 1;
  } catch {
    return 0;
  }
}

/** 抢占一次性标记；并发调用下只有创建成功的那个进程拿到 true */
function claim(path) {
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch {
    return false;
  }
}

/** 清掉过期的状态文件 */
function cleanup(dir, now) {
  try {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (now - statSync(path).mtimeMs > STATE_TTL_MS) unlinkSync(path);
    }
  } catch {
    // 文件被占用时忽略
  }
}

const isPositive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

function count(regex, text) {
  return (text.slice(0, 4000).match(regex) || []).length;
}

/** 输出 hook 结果；转成纯 ASCII，避免 Windows 下按本地代码页解码导致乱码 */
function emit(event, additionalContext) {
  const json = JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } });
  const ascii = json.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  writeSync(1, ascii);
}

const pad = (n) => String(n).padStart(2, "0");
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function fmtClock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}（${WEEKDAYS[d.getDay()]}）`;
}

function fmtBudget(sec) {
  if (sec >= 3600) return sec % 3600 === 0 ? `${sec / 3600} 小时` : `${Math.floor(sec / 3600)} 小时 ${Math.round((sec % 3600) / 60)} 分`;
  return sec % 60 === 0 ? `${sec / 60} 分钟` : `${Math.round(sec / 60)} 分钟`;
}

function fmtElapsed(sec) {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} 小时 ${pad(m)} 分` : `${m} 分 ${pad(s % 60)} 秒`;
}

// ---------- 入口 ----------

try {
  const mode = process.argv[2];
  if (mode === "rules") {
    emit("SessionStart", readRules(loadConfig(resolveDataDir())));
  } else if (mode === "doctor") {
    writeSync(1, `${doctor()}\n`);
  } else if (mode === "prompt" || mode === "tool") {
    const input = readInput();
    const dir = resolveDataDir();
    const config = loadConfig(dir);
    const now = Date.now();
    if (mode === "prompt") {
      emit("UserPromptSubmit", onPrompt(input, now, dir, config));
    } else {
      const note = onTool(input, now, dir, config);
      if (note) emit("PostToolUse", note);
    }
  }
} catch {
  // 出错时静默放行
}
