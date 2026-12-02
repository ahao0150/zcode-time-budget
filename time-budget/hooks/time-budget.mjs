#!/usr/bin/env node
/**
 * ZCode 时间预算 hook
 *
 * 每轮对话注入时间参数（当前时刻、本轮预算、有效已用时长），让模型按预算控制思考与行动节奏。
 *
 *   node time-budget.mjs rules     SessionStart：注入节奏规则（pace-rules.md）
 *   node time-budget.mjs prompt    UserPromptSubmit：推断本轮预算，开始计时
 *   node time-budget.mjs pretool   PreToolUse（慢工具）：记录开始时刻，用于扣除命令/子代理等待耗时
 *   node time-budget.mjs tool      PostToolUse：结算等待时长、累计工具调用与阶段状态，在关键节点提醒
 *   node time-budget.mjs toolfail  PostToolUseFailure：结算等待时长与调用记录（不注入提醒）
 *   node time-budget.mjs doctor    手动自检：打印运行时、数据目录、生效配置，并跑一遍自测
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
  /** 各档默认预算（分钟）：fast 轻量 / normal 常规开发 / large 复合开发 / deep 重任务 */
  budgetMin: { fast: 2, normal: 8, large: 20, deep: 40 },
  /** 每轮最多提醒次数（0 表示不提醒），避免长任务被刷屏 */
  maxNotes: 12,
};
/** 状态文件保留时长 */
const STATE_TTL_MS = 24 * 60 * 60 * 1000;
/** normal 档已写入独立文件数达到此阈值时，自动校准升档至 large */
const CALIBRATE_FILES_THRESHOLD = 4;

/** 命中后倾向按"轻量请求"处理的措辞 */
const FAST_WORDS = /快速|快点|赶紧|马上|立刻|立即|简单|随手|顺便|顺带|只改|只要|只需|一句话|直接(?:给|说|回|告诉|改)|别想|不用想|不要想|小改|秒回/g;
/** 命中后倾向按"重任务"处理的措辞 */
const DEEP_WORDS = /重构|架构|彻底|深入|仔细|认真|全面|排查|审计|评审|调研|研究|设计|疑难|复杂|完整|详细|穷举|逐行|深度|缜密|严谨/g;
/** 纯提问里常见的疑问词 */
const QUESTION_WORDS = /什么|为什么|为啥|怎么|怎样|如何|哪个|哪些|哪里|哪儿|是否|会不会|有没有|是不是|能不能|可不可以|区别|意思|干嘛|多大|多少|多久|吗|呢|\?|？/;
/** 要求动手做事时常见的动词 */
const ACTION_WORDS = /实现|添加|加上|新增|修改|改成|修复|修一下|改一下|解决|处理|搞定|写|创建|新建|删除|去掉|重构|迁移|替换|补上|补齐|补充|接入|支持|优化|调整|封装|抽出|合并|拆分|重写|部署|安装|配置|执行|运行|做成|做个|做一个|帮我做|给我做|开发|生成|构建|制作|打包|转成|搞|弄/;
/** 明确涉及代码或工程变更的强动作词（排除“写一份反馈”这类文本通用动词） */
const STRONG_CODE_ACTION = /实现|添加|加上|新增|修改|改成|修复|修一下|改一下|解决|删除|去掉|重构|迁移|替换|补上|补齐|接入|支持|优化|调整|封装|抽出|合并|拆分|重写|部署|安装|配置|执行|运行|开发|构建|打包|转成/;
/** 纯写作、总结、信息查询类请求词 */
const TEXT_TASK_WORDS = /反馈|总结|概括|汇报|复盘|整理|梳理|对比|比较|评价|评估|翻译|润色|解释|说明|介绍|列出|清单|记录|报告|提纲|大纲|草案|感想|建议/;
/** 工程与代码对象词：与“写/做/生成”搭配时视为开发任务，不落入纯文本轻档 */
const CODE_TARGET_WORDS = /代码|文件|函数|方法|接口|组件|模块|页面|插件|脚本|测试|用例|样式|配置|数据库|数据表|字段|变量|类型|逻辑|功能|特性|编译|构建|依赖|报错|异常|bug|api|ui|css|html|ts|js|json|sql|hook/i;
/** 复合或高复杂度开发信号词 */
const COMPLEX_DEV_WORDS = /多模块|全链路|端到端|子系统|卡顿|掉帧|性能优化|播放性能|渲染性能|内存泄漏|并发|竞态|死锁|回归测试|联调|导出回导|去烘焙/;
/** 用于统计多目标并列动作的子句动作词 */
const CLAUSE_ACTION_RE = /实现|添加|加上|新增|修改|改成|修复|解决|创建|新建|删除|去掉|迁移|替换|补上|补齐|补充|接入|支持|优化|调整|封装|重构|重写|开发|构建|提速|集成|同步|回导/;
/** "继续"之类的续接消息：沿用上一轮的预算，重新计时 */
const CONTINUE_RE = /^(?:请|好|嗯|那|ok|okay)?\s*(?:继续|接着|往下|下一步|go\s*on|continue)/i;

/** 工具分类 */
const WRITE_TOOL_RE = /^(?:Edit|Write|ApplyPatch|MultiEdit|NotebookEdit|ReplaceFile|CreateFile)$/i;
const READ_TOOL_RE = /^(?:Read|Glob|Grep|LS|ListDir|Find|Search|WebFetch|WebSearch|ReadSession|ListSessions|ListProjects|TodoRead)$/i;
const EXEC_TOOL_RE = /^(?:Bash|Agent|Task|Shell)$/i;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const statePath = (dir, sid) => join(dir, `${sid}.json`);
const callsPath = (dir, sid) => join(dir, `${sid}.calls`);
const waitsPath = (dir, sid) => join(dir, `${sid}.waits`);
const notesPath = (dir, sid) => join(dir, `${sid}.notes`);
const markPath = (dir, sid, name) => join(dir, `${sid}.${name}`);
const pendingPath = (dir, sid, tid) => join(dir, `${sid}.p_${tid}`);

// ---------- 每轮开始 ----------

const OPENER = {
  explicit: (b) => `本轮限时 ${fmtBudget(b)}：按这个时长安排节奏，到点交付。`,
  fast: (b) => `本轮预算约 ${fmtBudget(b)}：这是轻量请求，不展开推演，直接给结果。`,
  normal: (b) => `本轮预算约 ${fmtBudget(b)}：思考保持简短，够决定下一步就停；动手一次到位，不反复推敲。`,
  large: (b) => `本轮预算约 ${fmtBudget(b)}：这是多目标或复合开发任务，先拆清关键路径再推进，不反复推翻。`,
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

  // 上一轮的计数、等待和标记一并清掉
  for (const name of readdirSync(dir)) {
    if (name.startsWith(`${sid}.`) && name !== `${sid}.json`) unlinkSync(join(dir, name));
  }
  writeFileSync(statePath(dir, sid), JSON.stringify({ start: now, budgetSec, level, calibrated: false }));

  return `[时间预算] 现在 ${fmtClock(now)}。${OPENER[level](budgetSec)}`;
}

/**
 * 按消息的措辞、结构和篇幅判断任务量：fast / normal / large / deep。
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
  if (isTextOnlyTask(t)) return "fast";
  if (isLargeTask(t)) return "large";
  return "normal";
}

/** 纯写作/总结/信息查询类请求（无代码改动意图且篇幅适中）归入 fast */
function isTextOnlyTask(t) {
  if (t.length > 400 || !TEXT_TASK_WORDS.test(t)) return false;
  if (STRONG_CODE_ACTION.test(t)) return false;
  if (ACTION_WORDS.test(t) && CODE_TARGET_WORDS.test(t)) return false;
  return true;
}

/** 多目标并列开发或高复杂度性能/多模块任务归入 large */
function isLargeTask(t) {
  if (!ACTION_WORDS.test(t) && !COMPLEX_DEV_WORDS.test(t)) return false;
  if (COMPLEX_DEV_WORDS.test(t) && ACTION_WORDS.test(t)) return true;

  // 编号/项目符号列表串联多个子任务
  const listItems = t.split(/\r?\n/).filter((l) => /^\s*(?:\d+[.、)）]|[-*•])\s*\S{3,}/.test(l));
  if (listItems.length >= 3 && listItems.filter((l) => CLAUSE_ACTION_RE.test(l)).length >= 2) return true;

  // 逗号/分号/顿号/加号/连接词串联多个独立动作子句
  const clauses = t
    .split(/[\r\n;；。！!+＋]+|(?:，|,)\s*(?:再|并|并且|同时|另外|以及|还要|顺便)|(?:并且|同时|另外|以及|再把|并把|还要)/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
  if (clauses.filter((c) => CLAUSE_ACTION_RE.test(c)).length >= 3) return true;

  // 单动作词后用 + / 、 串联 >= 4 个独立模块/子目标（例如“支持 A + B + C + D”）
  const plusParts = t.split(/\s*[+＋]\s*/).map((s) => s.trim()).filter((s) => s.length >= 3);
  if (plusParts.length >= 4 && ACTION_WORDS.test(t)) return true;

  return false;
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

// ---------- 慢工具开始（PreToolUse） ----------

function onPreTool(input, now, dir) {
  const sid = sessionIdOf(input);
  const state = readJson(statePath(dir, sid), null);
  if (!state || !Number.isFinite(state.start)) return;
  const tid = toolUseIdOf(input);
  if (!tid) return;
  writeFileSync(pendingPath(dir, sid, tid), String(now));
}

// ---------- 每次工具调用之后（PostToolUse / PostToolUseFailure） ----------

function onTool(input, now, dir, config, allowEmit = true) {
  const sid = sessionIdOf(input);
  const state = readJson(statePath(dir, sid), null);
  if (!state || !Number.isFinite(state.start) || !Number.isFinite(state.budgetSec) || state.budgetSec <= 0) return null;

  settleToolWait(input, now, dir, sid, state.start);

  const toolName = typeof input.tool_name === "string" ? input.tool_name : "";
  const kind = classifyTool(toolName);
  const files = kind === "write" ? extractWrittenFiles(toolName, input.tool_input) : [];
  appendFileSync(callsPath(dir, sid), `${now}\t${kind}\t${files.join("|")}\n`);

  if (!allowEmit) return null;
  if (countLines(notesPath(dir, sid)) >= config.maxNotes) return null;

  const stats = readCallStats(callsPath(dir, sid));
  const elapsed = Math.max(0, now - state.start) / 1000;
  const waitSec = totalWaitSec(dir, sid, state.start, now, elapsed);
  const effectiveElapsed = Math.max(0, elapsed - waitSec);

  // 允许对自动推断的预算做一次静态重估升档（显式限时绝不改动）
  const calNote = tryCalibrate(dir, sid, state, stats, config);
  if (calNote) {
    appendFileSync(notesPath(dir, sid), "calibrate\n");
    return calNote;
  }

  const ratioPrefix = state.calibrated ? "r1_" : "r";
  const mark = nextMark(dir, sid, state, effectiveElapsed / state.budgetSec, stats, ratioPrefix);
  if (!mark) return null;

  appendFileSync(notesPath(dir, sid), `${mark.kind}:${mark.key}\n`);
  return noteFor(mark, state.budgetSec, elapsed, waitSec, stats);
}

/** 结算本次慢工具等待时间，并清理 pending 文件 */
function settleToolWait(input, now, dir, sid, stateStart) {
  const tid = toolUseIdOf(input);
  if (!tid) return;
  const p = pendingPath(dir, sid, tid);
  if (!existsSync(p)) return;
  try {
    const startMs = Number(readFileSync(p, "utf8").trim());
    unlinkSync(p);
    if (Number.isFinite(startMs) && startMs >= stateStart && now > startMs) {
      appendFileSync(waitsPath(dir, sid), `${startMs}\t${now}\n`);
    }
  } catch {
    // 并发清理时忽略
  }
}

/** 合并所有已完成和进行中的工具等待时间区间，避免并发工具重复扣时 */
function totalWaitSec(dir, sid, stateStart, now, elapsedSec) {
  const intervals = [];
  try {
    const raw = readFileSync(waitsPath(dir, sid), "utf8");
    for (const line of raw.split("\n")) {
      if (!line) continue;
      const [s, e] = line.split("\t").map(Number);
      if (Number.isFinite(s) && Number.isFinite(e) && e > s && s >= stateStart) {
        intervals.push([s, Math.min(e, now)]);
      }
    }
  } catch {
    // 尚无等待记录
  }
  try {
    const prefix = `${sid}.p_`;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const s = Number(readFileSync(join(dir, name), "utf8").trim());
      if (Number.isFinite(s) && s >= stateStart && now > s) {
        intervals.push([s, now]);
      }
    }
  } catch {
    // 忽略读取竞态
  }
  if (intervals.length === 0) return 0;

  intervals.sort((a, b) => a[0] - b[0]);
  let totalMs = 0;
  let [curS, curE] = intervals[0];
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      totalMs += curE - curS;
      curS = s;
      curE = e;
    }
  }
  totalMs += curE - curS;
  return Math.min(elapsedSec, totalMs / 1000);
}

/** 自动校准：仅对自动推断的 fast / normal 档触发一次 */
function tryCalibrate(dir, sid, state, stats, config) {
  if (state.level === "explicit" || state.calibrated) return null;
  let nextLevel = null;
  let reason = "";
  if (state.level === "fast" && stats.hasWrite) {
    nextLevel = "normal";
    reason = "检测到已开始修改代码，超出轻量档预期";
  } else if (state.level === "normal" && stats.writtenFiles.size >= CALIBRATE_FILES_THRESHOLD) {
    nextLevel = "large";
    reason = `检测到已修改 ${stats.writtenFiles.size} 个文件，工作量超出常规档`;
  }
  if (!nextLevel) return null;
  const nextBudgetSec = config.budgetMin[nextLevel] * 60;
  if (!Number.isFinite(nextBudgetSec) || nextBudgetSec <= state.budgetSec) return null;
  if (!claim(markPath(dir, sid, "cal"))) return null;

  state.level = nextLevel;
  state.budgetSec = nextBudgetSec;
  state.calibrated = true;
  writeFileSync(statePath(dir, sid), JSON.stringify(state));
  return `[时间预算] ${reason}，预算已自动校准为 ${fmtBudget(nextBudgetSec)}（仅校准一次）。`;
}

/** 返回本次应当提醒的节点（已提醒过的跳过），没有则返回 null */
function nextMark(dir, sid, state, ratio, stats, ratioPrefix) {
  if (ratio >= 0.5) {
    const key = ratio < 1 ? "0.5" : ratio < 1.5 ? "1" : ratio < 2 ? "1.5" : String(Math.floor(ratio));
    if (claim(markPath(dir, sid, `${ratioPrefix}${key}`))) return { kind: "ratio", key };
  }
  // 连续只读探索告警：非轻量档、尚未开始写入时，对过度调研精准提醒
  if (!stats.hasWrite && state.level !== "fast") {
    const rsHit = readStreakMarks(state.budgetSec).filter((m) => stats.readsSinceWrite >= m).pop();
    if (rsHit !== undefined && claim(markPath(dir, sid, `rs${rsHit}`))) {
      return { kind: "read_streak", key: String(rsHit) };
    }
  }
  // 取已越过的最大调用次数节点，并发调用时不会因为跳号而漏掉
  const hit = callMarks(state.budgetSec).filter((m) => stats.calls >= m).pop();
  if (hit !== undefined && claim(markPath(dir, sid, `c${hit}`))) return { kind: "calls", key: String(hit) };
  return null;
}

/** 连续只读探索提醒阈值：normal 约 8 次、large 约 11 次、deep 约 16 次 */
function readStreakMarks(budgetSec) {
  const base = Math.min(16, Math.max(6, Math.round(6 + (budgetSec / 60) * 0.25)));
  return [base, base * 2];
}

/** 工具调用次数的提醒节点：预算越长，节点越稀疏 */
function callMarks(budgetSec) {
  const base = Math.min(60, Math.max(8, Math.round((budgetSec / 60) * 2.5)));
  return [1, 2, 4, 8, 16].map((k) => base * k);
}

function noteFor({ kind, key }, budgetSec, elapsed, waitSec, stats) {
  const effective = Math.max(0, elapsed - waitSec);
  const used = waitSec >= 10
    ? `有效用时 ${fmtElapsed(effective)}（含工具等待 ${fmtElapsed(waitSec)}）/ 预算 ${fmtBudget(budgetSec)}`
    : `已用 ${fmtElapsed(elapsed)} / 预算 ${fmtBudget(budgetSec)}`;

  if (kind === "read_streak") {
    return `[时间预算] ${used}，已连续 ${stats.readsSinceWrite} 次只读探索仍未修改代码。信息够用就立刻转入实现，避免过度调研。`;
  }
  if (kind === "calls") {
    return `[时间预算] ${used}，工具调用已达 ${stats.calls} 次。合并可并行的操作，让每次调用都直接推进交付。`;
  }
  if (key === "0.5") {
    return stats.hasWrite
      ? `[时间预算] ${used}（过半），工具调用 ${stats.calls} 次。停止扩展调查，集中完成核心改动。`
      : `[时间预算] ${used}（过半），工具调用 ${stats.calls} 次，尚未修改代码。停止扩展调查，尽快转入实现。`;
  }
  if (key === "1") {
    return stats.hasWrite
      ? `[时间预算] ${used}（到点），工具调用 ${stats.calls} 次。不再扩 scope，聚焦核心改动与最小验证。`
      : `[时间预算] ${used}（到点），工具调用 ${stats.calls} 次，尚未修改代码。收敛方案，只做交付必需的步骤或直接汇报结论。`;
  }
  if (key === "1.5") {
    return stats.hasWrite
      ? `[时间预算] ${used}（超出 50%），工具调用 ${stats.calls} 次。进入收尾：不再改新功能，优先跑通最小验证（类型检查/核心测试）后交付，未完成项如实列出。`
      : `[时间预算] ${used}（超出 50%），工具调用 ${stats.calls} 次。停止调研，交付已有结果，未完成的如实列出。`;
  }
  const overPct = Math.round((Number(key) - 1) * 100);
  return stats.hasWrite
    ? `[时间预算] ${used}（超出 ${overPct}%），工具调用 ${stats.calls} 次。立即收敛：只完成当前必需的最小验证并交付已有结果，未完成项如实列出，不再展开新修改。`
    : `[时间预算] ${used}（超出 ${overPct}%），工具调用 ${stats.calls} 次。立即停止调查并汇报已有结论。`;
}

function classifyTool(toolName) {
  if (!toolName) return "other";
  if (WRITE_TOOL_RE.test(toolName)) return "write";
  if (READ_TOOL_RE.test(toolName)) return "read";
  if (EXEC_TOOL_RE.test(toolName)) return "exec";
  return "other";
}

/** 从写入类工具的 tool_input 中提取目标文件路径列表 */
function extractWrittenFiles(toolName, rawInput) {
  let obj = rawInput;
  if (typeof rawInput === "string") {
    try { obj = JSON.parse(rawInput); } catch { obj = null; }
  }
  if (!obj || typeof obj !== "object") return [];

  const found = new Set();
  const add = (p) => {
    if (typeof p !== "string") return;
    const norm = p.replace(/[\r\n\t|]/g, "").replace(/\\/g, "/").trim().toLowerCase();
    if (norm) found.add(norm);
  };

  for (const field of ["file_path", "filePath", "path", "target_file", "notebook_path"]) {
    add(obj[field]);
  }
  if (/ApplyPatch/i.test(toolName)) {
    const patchText = typeof obj.patch === "string" ? obj.patch : typeof obj.input === "string" ? obj.input : "";
    for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) {
      add(m[1]);
    }
  }
  return [...found];
}

/** 读取调用日志，汇总次数、是否已写入、自上次写入以来的只读次数、已修改独立文件集 */
function readCallStats(path) {
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { calls: 0, hasWrite: false, readsSinceWrite: 0, writtenFiles: new Set() };
  }
  const lines = raw.split("\n");
  let calls = 0;
  let hasWrite = false;
  let readsSinceWrite = 0;
  const writtenFiles = new Set();
  for (let i = 0; i < lines.length - 1; i++) {
    calls++;
    const parts = lines[i].split("\t");
    const kind = parts[1] ?? "other";
    if (kind === "write") {
      hasWrite = true;
      readsSinceWrite = 0;
      if (parts[2]) {
        for (const f of parts[2].split("|")) {
          if (f) writtenFiles.add(f);
        }
      }
    } else if (kind === "read") {
      readsSinceWrite++;
    }
  }
  return { calls, hasWrite, readsSinceWrite, writtenFiles };
}

// ---------- 会话开始：注入节奏规则 ----------

/** 读取 pace-rules.md，并把 {{fast}} {{normal}} {{large}} {{deep}} 换成生效的预算 */
function readRules(config) {
  const minutes = (level) => fmtBudget(config.budgetMin[level] * 60);
  return readFileSync(join(SCRIPT_DIR, "pace-rules.md"), "utf8")
    .trim()
    .replace(/\{\{(fast|normal|large|deep)\}\}/g, (_, level) => minutes(level));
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

function toolUseIdOf(input) {
  const raw = input.tool_use_id ?? input.toolUseId;
  if (typeof raw !== "string" || !raw.trim()) return "";
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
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
  } else if (mode === "prompt" || mode === "pretool" || mode === "tool" || mode === "toolfail") {
    const input = readInput();
    const dir = resolveDataDir();
    const config = loadConfig(dir);
    const now = Date.now();
    if (mode === "prompt") {
      emit("UserPromptSubmit", onPrompt(input, now, dir, config));
    } else if (mode === "pretool") {
      onPreTool(input, now, dir);
    } else if (mode === "toolfail") {
      onTool(input, now, dir, config, false);
    } else {
      const note = onTool(input, now, dir, config, true);
      if (note) emit("PostToolUse", note);
    }
  }
} catch {
  // 出错时静默放行
}
